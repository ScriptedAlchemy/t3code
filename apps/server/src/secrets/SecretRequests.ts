// Answers stay in the secret store behind one-use refs; orchestration records only request status.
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
import type { BrowserCredentialBinding } from "@t3tools/contracts/browserCredential";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import {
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
import type { McpThreadCaller } from "../mcp/McpInvocationContext.ts";
import * as ApprovedSecretUse from "./ApprovedSecretUse.ts";
import {
  consumedValueMayBeHandedOut,
  existingFileIsWithheld,
  SECRET_REF_TTL_MS,
  secretRefExpired,
  sweepKeepsEntry,
  sweepMayDropEntry,
  sweepRemovesFileFirst,
} from "./secretRefRules.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_NAME_PATTERN = /^[0-9a-f]{32}(\.partial)?$/;

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({
    projectId: Schema.String,
    value: Schema.String,
    savedAt: Schema.Number,
    approvalId: Schema.optionalKey(Schema.Never),
    deliveredFile: Schema.optionalKey(Schema.Never),
  }),
);
// Only the in-memory broker holds a browser credential. A restart invalidates its marker.
const StoredApproval = Schema.fromJsonString(
  Schema.Struct({
    projectId: Schema.String,
    savedAt: Schema.Number,
    threadId: ThreadId,
    turnItemId: TurnItemId,
    approvalId: Schema.String,
  }),
);
// Earlier builds marked files that had already been delivered from typed answers.
const decodeDeliveredFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      deliveredFile: Schema.Literal(true),
      approvalId: Schema.optionalKey(Schema.Never),
      value: Schema.optionalKey(Schema.Never),
    }),
  ),
);
const encodeApproval = Schema.encodeEffect(StoredApproval);
const decodeApproval = Schema.decodeUnknownOption(StoredApproval);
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

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly answer: (
      input: SecretRequestAnswerInput,
      principal?: AuthenticatedSession,
    ) => Effect.Effect<void, SecretRequestError>;
    readonly fillBrowserField: <A, E, R>(
      input: {
        readonly ref: SecretRef;
        readonly projectId: ProjectId;
        readonly caller: McpThreadCaller;
        readonly binding: BrowserCredentialBinding;
        readonly outcome?: ApprovedSecretUse.DeliveryInput["outcome"];
      },
      sink: (
        value: string,
        validate: Effect.Effect<void, SecretRequestError>,
      ) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SecretRequestError, R>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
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
  const approvals = yield* ApprovedSecretUse.ApprovedSecretUse;
  const resolver = yield* SecretResolver.SecretResolver;
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie)),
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
    const record = Effect.fn("SecretRequests.recordAnswer")(function* (saving: boolean) {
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

    if (item.browserUse !== undefined && input.answer.type !== "decline") {
      if (principal === undefined || item.fields !== undefined || "values" in input.answer)
        return yield* new SecretRequestError({ reason: "fields_mismatch" });
      const ref = yield* refFor(input.threadId, item.id);
      const card = { threadId: input.threadId, turnItemId: TurnItemId.make(item.id) };
      const close = closeCard(card);
      return yield* approvals
        .approve(
          {
            ...card,
            ref,
            principal,
            ...(input.answer.type === "reference"
              ? { reference: input.answer.reference }
              : { value: input.answer.secret }),
          },
          (approvalId) =>
            Effect.gen(function* () {
              const encoded = yield* encodeApproval({
                ...card,
                projectId: records.thread.projectId,
                savedAt: yield* Clock.currentTimeMillis,
                approvalId,
              }).pipe(Effect.orDie);
              yield* store
                .create(storeName(ref), new TextEncoder().encode(encoded))
                .pipe(
                  Effect.mapError(
                    (cause) => new SecretRequestError({ reason: "store_failed", cause }),
                  ),
                );
              yield* record(true);
            }),
          close,
        )
        .pipe(
          Effect.onError(() =>
            removeAnswered(input.threadId, item).pipe(Effect.andThen(close("revoked"))),
          ),
        );
    }
    // Overwrite before recording under answerLock so retries replace stale values from failed attempts.
    const values =
      input.answer.type === "decline"
        ? undefined
        : input.answer.type === "reference" && item.fields === undefined
          ? [[undefined, yield* readReference(input.answer.reference)] as const]
          : (answerValues(item, input.answer) ??
            (yield* new SecretRequestError({ reason: "fields_mismatch" })));
    const removeField = (field: FieldName) =>
      refFor(input.threadId, item.id, field).pipe(
        Effect.flatMap((ref) => store.remove(storeName(ref))),
        Effect.mapError(
          (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
        ),
      );
    if (values === undefined) {
      yield* Effect.forEach(fieldNames(item), removeField);
    } else {
      const savedAt = yield* Clock.currentTimeMillis;
      const answeredFields = new Set(values.map(([field]) => field));
      const omittedFields = fieldNames(item).filter((field) => !answeredFields.has(field));
      // Cleared when interrupted too, or a retry would keep these values beside its own.
      yield* Effect.gen(function* () {
        yield* Effect.forEach(values, ([field, value]) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStored({
              projectId: records.thread.projectId,
              value,
              savedAt,
            }).pipe(Effect.orDie);
            yield* store
              .set(
                storeName(yield* refFor(input.threadId, item.id, field)),
                new TextEncoder().encode(encoded),
              )
              .pipe(
                Effect.mapError(
                  (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
                ),
              );
          }),
        );
        yield* Effect.forEach(omittedFields, removeField);
      }).pipe(Effect.onError(() => removeAnswered(input.threadId, item)));
    }
    yield* record(values !== undefined);
  }, answerLock.withPermits(1));

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const ref = yield* refFor(input.threadId, input.turnItemId);
      const stored = yield* store.get(storeName(ref)).pipe(Effect.orElseSucceed(Option.none));
      return Option.filter(stored, (bytes) => {
        const raw = new TextDecoder().decode(bytes);
        return Option.isSome(decodeStored(raw)) || Option.isSome(decodeApproval(raw));
      }).pipe(Option.map(() => ref));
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
    (card: { readonly threadId: ThreadId; readonly turnItemId: TurnItemId }) =>
    (end: ApprovedSecretUse.SecretUseEnd) =>
      Effect.gen(function* () {
        const { turnItemId } = card;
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

  const fillBrowserField: SecretRequests["Service"]["fillBrowserField"] = Effect.fn(
    "SecretRequests.fillBrowserField",
  )(function* (input, sink) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const approval = Option.flatMap(stored, (bytes) =>
      decodeApproval(new TextDecoder().decode(bytes)),
    );
    if (Option.isNone(approval) || approval.value.projectId !== input.projectId)
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    return yield* approvals
      .deliver(
        {
          approvalId: approval.value.approvalId,
          ref: input.ref,
          projectId: input.projectId,
          caller: input.caller,
          delivery: "secretRef",
          destination: { kind: "browser-field", binding: input.binding },
          outcome: input.outcome,
          onEnd: closeCard(approval.value),
        },
        sink,
      )
      .pipe(
        Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
        Effect.tapError(() =>
          Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
        ),
      );
  });

  /** A live ref's value, left in the store. */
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
    if (secretRefExpired(decoded.value.savedAt, yield* Clock.currentTimeMillis)) {
      yield* removeLogged(storeName(input.ref));
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    const value = yield* readRef(input);
    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!consumedValueMayBeHandedOut(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    return value;
  });

  const writeSecretFile = (dir: string, file: string, value: string) => {
    const partial = `${file}.partial`;
    return fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.chmod(dir, 0o700)),
      Effect.andThen(fileSystem.remove(partial, { force: true })),
      // `wx` never follows or replaces an existing path.
      Effect.andThen(
        fileSystem.writeFile(partial, new TextEncoder().encode(value), {
          flag: "wx",
          mode: 0o600,
        }),
      ),
      Effect.andThen(fileSystem.rename(partial, file)),
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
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
    if (
      item?.type !== "secret_request" ||
      item.secretStatus !== "saved" ||
      item.delivery !== "file"
    ) {
      return yield* new SecretRequestError({ reason: "not_a_file_request" });
    }
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const projectId = records.thread.projectId;
    const deliver = Effect.fn("SecretRequests.deliverFile")(function* (field: FieldName) {
      const ref = yield* refFor(input.threadId, item.id, field);
      const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
      // One use: the file counts as delivered only once the stored copy is gone. A retry with the
      // same clientRequestId gets the file the first call wrote and finishes that removal.
      const removeStored = removeLogged(storeName(ref)).pipe(
        Effect.flatMap((removed) =>
          consumedValueMayBeHandedOut(removed)
            ? Effect.succeed(file)
            : new SecretRequestError({ reason: "consume_failed" }),
        ),
      );
      if (yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        // Never mistake a leftover approval file for a retry of a one-use delivery.
        const stored = yield* store
          .get(storeName(ref))
          .pipe(
            Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })),
          );
        const holdsValue = Option.exists(stored, (bytes) =>
          Option.isSome(decodeStored(new TextDecoder().decode(bytes))),
        );
        if (existingFileIsWithheld({ stored: Option.isSome(stored), holdsValue }))
          return yield* new SecretRequestError({ reason: "ref_unavailable" });
        return yield* removeStored;
      }
      // The stored value goes only after the file is complete, so a failed write can retry.
      const value = yield* readRef({ ref, projectId });
      yield* writeSecretFile(filesDir, file, value);
      return yield* removeStored;
    });
    const { fields } = item;
    return yield* Effect.gen(function* () {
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
    }).pipe(consumeLock.withPermits(1));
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
      if (Option.isNone(stored)) continue;
      const raw = new TextDecoder().decode(stored.value);
      const decoded = decodeStored(raw);
      if (
        Option.isSome(decoded) &&
        sweepKeepsEntry({
          kind: "value",
          expired: secretRefExpired(decoded.value.savedAt, now),
          starting,
        })
      )
        continue;
      const approval = decodeApproval(raw);
      if (Option.isSome(approval)) {
        const expired = secretRefExpired(approval.value.savedAt, now);
        if (sweepKeepsEntry({ kind: "approval", expired, starting })) continue;
        yield* closeCard(approval.value)(starting ? "revoked" : "expired");
      }
      if (
        filesDir !== undefined &&
        sweepRemovesFileFirst({
          holdsValue: Option.isSome(decoded),
          deliveredEarlier: Option.isSome(decodeDeliveredFile(raw)),
        })
      ) {
        const file = path.join(filesDir, name.slice("secret-request-".length));
        const fileRemoved = yield* fileSystem.remove(file, { force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!sweepMayDropEntry(fileRemoved)) continue;
      }
      if (yield* removeLogged(name)) removed += 1;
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
  const sweep = Effect.andThen(sweepExpired, sweepExpiredFiles);
  yield* sweep;
  starting = false;
  yield* sweep.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return SecretRequests.of({ answer, savedRef, consume, saveToFile, savePasted, fillBrowserField });
});

export const layer = Layer.effect(SecretRequests, make);
