// Answers stay in the secret store behind one-use refs, or as approvals under SecretUsePolicy.
// Consuming tools keep values out of transcripts, projections, clients and model context.
// A `file` request instead moves its value to an owner-only file for the agent's own shell.
// A secret the user pasted in chat goes straight to such a file, with no card.
import {
  CommandId,
  SecretRef,
  type ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import {
  SecretDestination,
  SecretRequestError,
  type SecretRequestAnswerInput,
} from "@t3tools/contracts/secretRequest";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import * as ApprovedSecretUse from "./ApprovedSecretUse.ts";
import * as SecretUsePolicy from "./SecretUsePolicy.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;

const StoredCard = {
  projectId: Schema.String,
  savedAt: Schema.Number,
  /** Only on entries saved under SecretUsePolicy, whose cards close when the value is used. */
  threadId: Schema.optionalKey(ThreadId),
  turnItemId: Schema.optionalKey(TurnItemId),
};
const StoredSecret = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      value: Schema.String,
      approvalId: Schema.optionalKey(Schema.Never),
      ...StoredCard,
    }),
    Schema.Struct({
      approvalId: Schema.String,
      value: Schema.optionalKey(Schema.Never),
      ...StoredCard,
    }),
    Schema.Struct({
      deliveredFile: Schema.Literal(true),
      approvalId: Schema.optionalKey(Schema.Never),
      value: Schema.optionalKey(Schema.Never),
      ...StoredCard,
    }),
  ]),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
/** `undefined` names the value of a request without fields. */
type FieldName = string | undefined;
const fieldNames = (item: SecretRequestItem): ReadonlyArray<FieldName> =>
  item.fields?.map((field) => field.name) ?? [undefined];

/**
 * The answer's value per answered field, or undefined unless it answers every required field,
 * no unknown ones, and at least one.
 */
function answerValues(
  item: SecretRequestItem,
  answer: Exclude<SecretRequestAnswerInput["answer"], { readonly type: "decline" }>,
): ReadonlyArray<readonly [FieldName, string]> | undefined {
  if (item.fields === undefined)
    return "secret" in answer ? [[undefined, answer.secret]] : undefined;
  if (!("values" in answer)) return undefined;
  const { values } = answer;
  const entries: Array<readonly [string, string]> = [];
  for (const field of item.fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    if (value !== undefined) entries.push([field.name, value]);
    else if (field.optional !== true) return undefined;
  }
  return entries.length > 0 && entries.length === Object.keys(values).length ? entries : undefined;
}

export interface ConsumptionInput {
  readonly ref: SecretRef;
  readonly projectId: ProjectId;
  readonly caller?: McpThreadCaller | undefined;
  /** Where the value is written; the approval is bound to it and the sink is handed it. */
  readonly destination: SecretDestination;
  readonly outcome?: ApprovedSecretUse.DeliveryInput["outcome"];
}

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    /** Whether a card opened now needs approval of each use. See SecretUsePolicy. */
    readonly eachUse: Effect.Effect<boolean>;
    /** Whether it does not need it only because the plugin that asks cannot run. */
    readonly approvalPluginDown: Effect.Effect<boolean>;
    readonly answer: (
      input: SecretRequestAnswerInput,
      principal?: AuthenticatedSession,
    ) => Effect.Effect<void, SecretRequestError>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    /** Legacy typed values only; external approvals must stay scoped through a privileged sink. */
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
      readonly caller?: McpThreadCaller | undefined;
    }) => Effect.Effect<string, SecretRequestError>;
    /** `sink` receives, per input, the destination its approval is bound to. */
    readonly withConsumed: <A, E, R>(
      inputs: ReadonlyArray<ConsumptionInput>,
      sink: (
        values: ReadonlyArray<string>,
        validate: Effect.Effect<void, SecretRequestError>,
        destinations: ReadonlyArray<SecretDestination>,
      ) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SecretRequestError, R>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
      readonly caller?: McpThreadCaller | undefined;
      /** The command's own files; the approval is bound to this request's card. */
      readonly destination: SecretDestination;
    }) => Effect.Effect<
      { readonly file: string } | { readonly files: { readonly [name: string]: string } },
      SecretRequestError
    >;
    /**
     * Writes a secret the user pasted in chat, or one read through `reference`, to an owner-only
     * file and returns its path. None when the key's file already holds another value, which must
     * not pass for this one.
     */
    readonly savePasted: (
      input: {
        readonly threadId: ThreadId;
        /** The provider session's namespace, so two sessions' keys never share a file. */
        readonly requestNamespace: string;
        readonly requestKey: string;
      } & ({ readonly value: string } | { readonly reference: SecretReference }),
    ) => Effect.Effect<Option.Option<string>, SecretRequestError>;
  }
>()("t3/secrets/SecretRequests") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  // Has already looked for the salt that this service creates below.
  const policy = yield* SecretUsePolicy.SecretUsePolicy;
  const approvals = yield* ApprovedSecretUse.ApprovedSecretUse;
  const resolver = yield* SecretResolver.SecretResolver;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(
        yield* store.getOrCreateRandom(SecretUsePolicy.SECRET_REQUEST_SALT, 32).pipe(Effect.orDie),
      ),
    ),
  ).pipe(Effect.orDie);
  const refFor = (threadId: ThreadId, turnItemId: string, field?: string) =>
    mac
      .sign(
        refKey,
        new TextEncoder().encode(
          field === undefined
            ? `${threadId}\u0000${turnItemId}`
            : `${threadId}\u0000${turnItemId}\u0000${field}`,
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tag) => SecretRef.make(`${SECRET_REF_PREFIX}${Hex.encode(tag).slice(0, 32)}`)),
      );
  const removeAnswered = (threadId: ThreadId, item: SecretRequestItem) =>
    Effect.forEach(fieldNames(item), (field) =>
      refFor(threadId, item.id, field).pipe(Effect.flatMap((ref) => removeLogged(storeName(ref)))),
    );

  // One answer at a time: fields are stored one by one, so two racing answers could otherwise
  // each keep some of their values on one card.
  const answerLock = yield* Semaphore.make(1);
  const answer: SecretRequests["Service"]["answer"] = Effect.fn("SecretRequests.answer")(function* (
    input,
    principal,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "secret_request.answer": input.answer.type,
    });
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (item.secretStatus !== "pending") {
      return yield* new SecretRequestError({
        reason:
          item.browserUse !== undefined && item.secretStatus === "cancelled"
            ? "browser_field_ended"
            : "already_answered",
      });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    // The card's own rule holds even if the plugin that asked for it is gone by now.
    const eachUse =
      item.browserUse !== undefined || item.useApproval === "each-use" || policy.eachUse();
    const complete = Effect.fn("SecretRequests.recordAnswer")(function* (
      values: ReadonlyArray<readonly [FieldName, string]> | undefined,
      approvalId?: string,
    ) {
      const saving = values !== undefined || approvalId !== undefined;
      const removeField = (field: FieldName) =>
        refFor(input.threadId, item.id, field).pipe(
          Effect.flatMap((ref) => store.remove(storeName(ref))),
          Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
        );
      if (!saving) {
        yield* Effect.forEach(fieldNames(item), removeField);
      } else {
        const savedAt = yield* Clock.currentTimeMillis;
        const fields = approvalId === undefined ? values! : [[undefined, undefined] as const];
        const answered = new Set(fields.map(([field]) => field));
        const storeValues = Effect.forEach(fields, ([field, value]) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStored({
              projectId: records.thread.projectId,
              savedAt,
              ...(eachUse
                ? { threadId: input.threadId, turnItemId: TurnItemId.make(item.id) }
                : {}),
              ...(approvalId === undefined ? { value: value! } : { approvalId }),
            }).pipe(Effect.orDie);
            // Typed values overwrite under answerLock, so a retry replaces what a failed attempt left.
            const write = approvalId === undefined ? store.set : store.create;
            yield* write(
              storeName(yield* refFor(input.threadId, item.id, field)),
              new TextEncoder().encode(encoded),
            ).pipe(
              Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
            );
          }),
        );
        // Cleared when interrupted too, or a retry would keep these values beside its own.
        yield* storeValues.pipe(
          Effect.andThen(
            Effect.forEach(
              fieldNames(item).filter((field) => !answered.has(field)),
              removeField,
            ),
          ),
          Effect.onError(() => removeAnswered(input.threadId, item)),
        );
      }
      const secretStatus = saving ? "saved" : "declined";
      yield* threadManagement
        .dispatch({
          type: "secret_request.record",
          commandId: CommandId.make("secret-request:" + item.id + ":" + secretStatus),
          threadId: input.threadId,
          runId: item.runId!,
          nodeId: item.nodeId!,
          turnItemId: item.id,
          label: item.label,
          reason: item.reason,
          ...(item.url === undefined ? {} : { url: item.url }),
          ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
          ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
          ...(item.fields === undefined ? {} : { fields: item.fields }),
          ...(item.browserUse === undefined ? {} : { browserUse: item.browserUse }),
          secretStatus,
        })
        .pipe(
          Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
          Effect.tapError(() => (saving ? removeAnswered(input.threadId, item) : Effect.void)),
        );
      if (!saving) return;
      const recorded = yield* threadManagement
        .getThreadRecords(input.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          messageRoles: [],
        })
        .pipe(
          Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        );
      const card = recorded.turnItems.find((candidate) => candidate.id === item.id);
      if (card?.type !== "secret_request" || card.secretStatus !== "saved") {
        yield* removeAnswered(input.threadId, item);
        return yield* new SecretRequestError({ reason: "agent_stopped" });
      }
    });
    const approve = Effect.fn("SecretRequests.approve")(function* (
      granted: AuthenticatedSession,
      source: { readonly reference: SecretReference } | { readonly value: string },
    ) {
      const close = closeCard({ threadId: input.threadId, turnItemId: item.id });
      yield* approvals
        .approve(
          {
            threadId: input.threadId,
            turnItemId: input.turnItemId,
            ref: yield* refFor(input.threadId, item.id),
            principal: granted,
            ...source,
          },
          (approvalId) => complete(undefined, approvalId),
          close,
        )
        .pipe(
          Effect.onError(() =>
            removeAnswered(input.threadId, item).pipe(
              // The approval can end just after the card was recorded as saved.
              Effect.andThen(close("revoked")),
            ),
          ),
        );
    });
    if (input.answer.type === "reference") {
      if (item.fields !== undefined)
        return yield* new SecretRequestError({ reason: "fields_mismatch" });
      if (!eachUse)
        return yield* complete([[undefined, yield* readReference(input.answer.reference)]]);
      if (principal === undefined)
        return yield* new SecretRequestError({ reason: "reference_unreadable" });
      return yield* approve(principal, { reference: input.answer.reference });
    }
    // A value typed for a browser field is never stored: it lives in the approval until its one fill.
    if (item.browserUse !== undefined && input.answer.type === "save") {
      if (principal === undefined || !("secret" in input.answer) || item.fields !== undefined)
        return yield* new SecretRequestError({ reason: "fields_mismatch" });
      return yield* approve(principal, { value: input.answer.secret });
    }
    const values =
      input.answer.type === "decline"
        ? undefined
        : (answerValues(item, input.answer) ??
          (yield* new SecretRequestError({ reason: "fields_mismatch" })));
    yield* complete(values);
  }, answerLock.withPermits(1));

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const ref = yield* refFor(input.threadId, input.turnItemId);
      const stored = yield* store.get(storeName(ref)).pipe(Effect.orElseSucceed(Option.none));
      return Option.flatMap(stored, (bytes) => decodeStored(new TextDecoder().decode(bytes))).pipe(
        Option.filter((card) => !("deliveredFile" in card)),
        Option.map(() => ref),
      );
    },
  );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  // Serialize get/remove so concurrent consumers cannot read the same one-use ref.
  const consumeLock = yield* Semaphore.make(1);
  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      consumeLock.withPermits(1),
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /**
   * Closes a saved card with the reason its value can no longer be used, so every
   * client shows when a fresh request is needed. Best effort: the consuming
   * operation's own result stands whether or not the card updates.
   */
  const closeCard =
    (card: { readonly threadId?: ThreadId; readonly turnItemId?: string }) =>
    (end: ApprovedSecretUse.SecretUseEnd) =>
      Effect.gen(function* () {
        if (card.threadId === undefined || card.turnItemId === undefined) return;
        const turnItemId = TurnItemId.make(card.turnItemId);
        const records = yield* threadManagement
          .getThreadRecords(card.threadId, ["turnItems"], {
            turnItemTypes: ["secret_request"],
            messageRoles: [],
          })
          .pipe(Effect.orElseSucceed(() => undefined));
        const item = records?.turnItems.find((candidate) => candidate.id === turnItemId);
        if (
          item?.type !== "secret_request" ||
          item.secretStatus !== "saved" ||
          item.runId === null ||
          item.nodeId === null
        )
          return;
        yield* threadManagement
          .dispatch({
            type: "secret_request.record",
            commandId: CommandId.make(`secret-request:${turnItemId}:ended:${end}`),
            threadId: card.threadId,
            runId: item.runId,
            nodeId: item.nodeId,
            turnItemId,
            label: item.label,
            reason: item.reason,
            ...(item.url === undefined ? {} : { url: item.url }),
            ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
            ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
            ...(item.fields === undefined ? {} : { fields: item.fields }),
            ...(item.browserUse === undefined ? {} : { browserUse: item.browserUse }),
            secretStatus: "cancelled",
            // Clients that predate `fillUncertain` still read the card, and say the value was used.
            ...(end === "uncertain"
              ? { secretEnd: "used" as const, fillUncertain: true }
              : { secretEnd: end }),
          })
          .pipe(
            Effect.asVoid,
            Effect.catch(() => Effect.logWarning("Could not close a secret request card", { end })),
          );
      });

  const readRef = Effect.fn("SecretRequests.readRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    if (Option.isNone(decoded) || decoded.value.projectId !== input.projectId) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    if (
      typeof decoded.value.value === "string" &&
      (yield* Clock.currentTimeMillis) - decoded.value.savedAt > SECRET_REF_TTL_MS
    ) {
      yield* removeLogged(storeName(input.ref));
      yield* closeCard(decoded.value)("expired");
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
    readonly caller?: McpThreadCaller | undefined;
  }) {
    const saved = yield* readRef(input);
    if (typeof saved.approvalId === "string")
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    if (typeof saved.value !== "string")
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    const value = saved.value;
    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    yield* closeCard(saved)("used");
    return value;
  });

  const withConsumed: SecretRequests["Service"]["withConsumed"] = Effect.fn(
    "SecretRequests.withConsumed",
  )(function* <A, E, R>(
    inputs: ReadonlyArray<ConsumptionInput>,
    sink: (
      values: ReadonlyArray<string>,
      validate: Effect.Effect<void, SecretRequestError>,
      destinations: ReadonlyArray<SecretDestination>,
    ) => Effect.Effect<A, E, R>,
  ) {
    const unique = new Map<SecretRef, ConsumptionInput>();
    const sameDestination = Schema.toEquivalence(SecretDestination);
    for (const input of inputs) {
      const previous = unique.get(input.ref);
      if (
        previous !== undefined &&
        (previous.projectId !== input.projectId ||
          previous.caller?.threadId !== input.caller?.threadId ||
          previous.caller?.providerSessionId !== input.caller?.providerSessionId ||
          previous.caller?.providerInstanceId !== input.caller?.providerInstanceId ||
          previous.caller?.subagent !== input.caller?.subagent ||
          !sameDestination(previous.destination, input.destination))
      )
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      unique.set(input.ref, input);
    }
    const pending = [...unique.values()];
    const claimed = new Map<SecretRef, { value: string; destination: SecretDestination }>();
    const validations: Array<Effect.Effect<void, SecretRequestError>> = [];
    const next = (index: number): Effect.Effect<A, E | SecretRequestError, R> =>
      Effect.suspend(() => {
        const input = pending[index];
        if (input === undefined) {
          const validate = Effect.forEach(validations, (check) => check, { discard: true });
          return validate.pipe(
            Effect.flatMap(() =>
              sink(
                inputs.map((input) => claimed.get(input.ref)!.value),
                validate,
                inputs.map((input) => claimed.get(input.ref)!.destination),
              ),
            ),
          );
        }
        return readRef(input).pipe(
          Effect.flatMap((saved) => {
            if (typeof saved.approvalId === "string") {
              // Each nested delivery keeps its revocation monitors alive through the final write.
              // The sink repeats validate after acquiring its own destination/thread lock.
              return approvals
                .deliver(
                  {
                    approvalId: saved.approvalId,
                    ref: input.ref,
                    projectId: input.projectId,
                    delivery: "secretRef",
                    caller: input.caller,
                    destination: input.destination,
                    onEnd: closeCard(saved),
                    outcome: input.outcome,
                  },
                  (value, validate, destination) => {
                    claimed.set(input.ref, { value, destination });
                    validations.push(validate);
                    return next(index + 1);
                  },
                )
                .pipe(
                  Effect.tap(() =>
                    Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" }),
                  ),
                  Effect.tapError(() =>
                    Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
                  ),
                );
            }
            // A browser field needs an approval bound to that exact field.
            if (input.destination.kind === "browser-field")
              return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
            return consume(input).pipe(
              Effect.flatMap((value) => {
                claimed.set(input.ref, { value, destination: input.destination });
                return next(index + 1);
              }),
            );
          }),
        );
      });
    return yield* next(0);
  });

  const writeSecretFile = (
    dir: string,
    file: string,
    value: string,
    validate?: Effect.Effect<void, SecretRequestError>,
  ) => {
    const partial = `${file}.partial`;
    // `wx` never follows or replaces an existing path.
    const write = fileSystem.writeFile(partial, new TextEncoder().encode(value), {
      flag: "wx",
      mode: 0o600,
    });
    const publish = fileSystem.rename(partial, file);
    return fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.chmod(dir, 0o700)),
      Effect.andThen(fileSystem.remove(partial, { force: true })),
      // Wait for native I/O to settle before cancellation can clean up either path.
      Effect.andThen(validate === undefined ? write : Effect.uninterruptible(write)),
      Effect.andThen(validate ?? Effect.void),
      Effect.andThen(validate === undefined ? publish : Effect.uninterruptible(publish)),
      Effect.catchTags({
        PlatformError: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
      }),
    );
  };

  const saveToFile: SecretRequests["Service"]["saveToFile"] = Effect.fn(
    "SecretRequests.saveToFile",
  )(function* (input) {
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    // Only a card that told the user the agent's commands can read the value may write it out.
    // A card closed after use still promised that, so a replay reaches the per-field refusal.
    if (
      item?.type !== "secret_request" ||
      (item.secretStatus !== "saved" && item.secretEnd === undefined) ||
      item.delivery !== "file"
    ) {
      return yield* new SecretRequestError({ reason: "not_a_file_request" });
    }
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const projectId = records.thread.projectId;
    const deliver = Effect.fn("SecretRequests.deliverFile")(function* (field: FieldName) {
      const ref = yield* refFor(input.threadId, item.id, field);
      const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
      const stored = yield* store
        .get(storeName(ref))
        .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
      const metadata = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isSome(stored) && Option.isNone(metadata))
        return yield* new SecretRequestError({ reason: "ref_unavailable" });
      if (Option.isSome(metadata) && typeof metadata.value.approvalId === "string") {
        if (
          metadata.value.projectId !== projectId ||
          (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => true)))
        )
          return yield* new SecretRequestError({ reason: "ref_unavailable" });
        let attempted = false;
        return yield* approvals
          .deliver(
            {
              approvalId: metadata.value.approvalId,
              ref,
              projectId,
              delivery: "file",
              caller: input.caller,
              destination: input.destination,
              onEnd: closeCard(metadata.value),
            },
            (value, validate) =>
              executor.withLock(
                input.threadId,
                Effect.gen(function* () {
                  yield* validate;
                  attempted = true;
                  yield* writeSecretFile(filesDir, file, value, validate);
                  return file;
                }),
              ),
          )
          .pipe(
            Effect.onError(() =>
              attempted
                ? executor.withLock(
                    input.threadId,
                    Effect.forEach(
                      [file, file + ".partial"],
                      (target) => fileSystem.remove(target, { force: true }),
                      { discard: true },
                    ).pipe(Effect.ignore),
                  )
                : Effect.void,
            ),
          );
      }
      return yield* Effect.gen(function* () {
        const exists = yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
        // Older typed deliveries removed the entire entry when the file was written.
        if (exists && Option.isNone(metadata) && item.secretStatus === "saved") return file;
        const saved = yield* readRef({ ref, projectId });
        if (exists && "deliveredFile" in saved) return file;
        if (typeof saved.value !== "string")
          return yield* new SecretRequestError({ reason: "ref_unavailable" });
        if (!exists) yield* writeSecretFile(filesDir, file, saved.value);
        if (saved.threadId === undefined) {
          // One use: the file counts as delivered only once the stored copy is gone.
          if (!(yield* removeLogged(storeName(ref))))
            return yield* new SecretRequestError({ reason: "consume_failed" });
          return file;
        }
        // Expiry needs the card identity after restart. Replace the value with metadata only.
        const marker = yield* encodeStored({
          projectId,
          threadId: input.threadId,
          turnItemId: TurnItemId.make(item.id),
          savedAt: saved.savedAt,
          deliveredFile: true,
        }).pipe(Effect.orDie);
        yield* store
          .set(storeName(ref), new TextEncoder().encode(marker))
          .pipe(
            Effect.mapError((cause) => new SecretRequestError({ reason: "consume_failed", cause })),
          );
        return file;
      }).pipe(consumeLock.withPermits(1));
    });
    const { fields } = item;
    if (fields === undefined) return { file: yield* deliver(undefined) };
    const files: Record<string, string> = {};
    for (const field of fields) {
      const file = yield* deliver(field.name).pipe(
        // An optional field the user left empty was never stored.
        Effect.catchIf(
          (error) => field.optional === true && error.reason === "ref_unavailable",
          () => Effect.undefined,
        ),
      );
      if (file !== undefined) files[field.name] = file;
    }
    return { files };
  });

  // The user chose this reference in the composer, so no card or approval stands behind the read.
  const readReference = Effect.fn("SecretRequests.readReference")(function* (
    reference: SecretReference,
  ) {
    // The resolver keeps failed reads for the server's life; a retry after unlocking must re-read.
    const [value] = yield* resolver.read([reference], { fresh: true });
    if (value === undefined || value.trim() === "") {
      return yield* new SecretRequestError({
        reason: "reference_unreadable",
        provider: yield* resolver.label(reference.provider),
      });
    }
    return value;
  });

  const savePasted: SecretRequests["Service"]["savePasted"] = Effect.fn(
    "SecretRequests.savePasted",
  )(function* (input) {
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const ref = yield* refFor(
      input.threadId,
      `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
    // Read outside the lock: a locked provider can wait on an unlock prompt.
    const value = "reference" in input ? yield* readReference(input.reference) : input.value;
    // A retry with the same clientRequestId gets the file the first call wrote, unchanged, so a
    // command already holding that path never reads another value.
    return yield* Effect.gen(function* () {
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        const kept = yield* fileSystem
          .readFile(file)
          .pipe(
            Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
          );
        // As bytes: decoding drops a byte-order mark, and encoding replaces broken Unicode.
        return Mac.timingSafeEqual(kept, new TextEncoder().encode(value))
          ? Option.some(file)
          : Option.none();
      }
      yield* writeSecretFile(filesDir, file, value);
      return Option.some(file);
    }).pipe(consumeLock.withPermits(1));
  });

  let starting = true;
  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    let removed = 0;
    for (const name of names) {
      const stored = yield* store.get(name).pipe(Effect.orElseSucceed(Option.none));
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      // Approvals live in memory, so none outlives the server that granted it.
      if (starting && Option.isSome(decoded) && typeof decoded.value.approvalId === "string")
        yield* closeCard(decoded.value)("revoked");
      if (Option.isSome(decoded) && now - decoded.value.savedAt <= SECRET_REF_TTL_MS) continue;
      // Keep the nonsecret marker while its file exists: otherwise an expired approval
      // could fall through to the legacy typed-file retry path after a restart.
      if (
        Option.isSome(decoded) &&
        typeof decoded.value.value !== "string" &&
        filesDir !== undefined &&
        (yield* fileSystem.exists(path.join(filesDir, name.slice("secret-request-".length))))
      )
        continue;
      if (yield* removeLogged(name)) {
        removed += 1;
        if (Option.isSome(decoded)) yield* closeCard(decoded.value)("expired");
      }
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );
  const sweepExpiredFiles = Effect.gen(function* () {
    if (filesDir === undefined || !(yield* fileSystem.exists(filesDir))) return;
    const now = yield* Clock.currentTimeMillis;
    let removed = 0;
    for (const name of yield* fileSystem.readDirectory(filesDir)) {
      if (!FILE_NAME_PATTERN.test(name)) continue;
      const file = path.join(filesDir, name);
      const { mtime } = yield* fileSystem.stat(file);
      if (Option.exists(mtime, (time) => now - time.getTime() <= SECRET_REF_TTL_MS)) continue;
      yield* fileSystem.remove(file);
      removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_files_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret files", cause)),
    Effect.withSpan("SecretRequests.sweepExpiredFiles"),
  );
  const sweep = Effect.andThen(sweepExpiredFiles, sweepExpired);
  yield* sweep;
  starting = false;
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return SecretRequests.of({
    eachUse: Effect.sync(policy.eachUse),
    approvalPluginDown: Effect.sync(policy.pluginDown),
    answer,
    savedRef,
    consume,
    withConsumed,
    saveToFile,
    savePasted,
  });
});

export const layer = Layer.effect(SecretRequests, make);
