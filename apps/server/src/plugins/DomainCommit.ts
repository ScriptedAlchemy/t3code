import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
  PluginCommandError,
  PluginCommandInput,
  PluginOperationJson,
  type PluginCommandResult,
  type PluginOperationScope,
  type PluginInvocationScope,
  type PluginProjectScope,
  type PluginReadScope,
} from "@t3tools/contracts/plugins";
import {
  type FeatureDomainPlan,
  FeatureTaskClaim,
  type FeatureDomainSnapshot,
  type FeatureDomainImplementation,
  type FeatureDomainValidationInput,
  type FeatureEnvironmentCommandHandler,
  type FeatureProjectCommandHandler,
  type FeatureProjectPlan,
  type ValidatedFeatureDomainCommandHandler,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { answersFromReceipt, refusesUnconfirmed } from "./commandRules.ts";
import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import { leaveOnInterrupt, storageScope, waitForCommit } from "./FeatureProjectStorageStore.ts";
import { hostTracingContext } from "./FeatureServiceBindings.ts";
import type { FeatureCommandPrincipal } from "./FeatureToolDispatch.ts";

export interface TaskPreparation {
  readonly commandScopeFence: DomainStore.CommandScopeFence;
  readonly queryProjectWorker?: FeatureDomainValidationInput["queryProjectWorker"];
  readonly snapshot: FeatureDomainSnapshot;
  readonly logicalTime: string;
  readonly allocatedIds: ReadonlyArray<string>;
  readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
}

export class DomainCommit extends Context.Service<
  DomainCommit,
  {
    readonly execute: (
      input: PluginCommandInput,
      principal: FeatureCommandPrincipal,
      options?: {
        readonly effects?: "data" | "host";
        /** Set only where a T3 client's own session sends the command. */
        readonly requestedByPerson?: boolean;
        /** Set only by the host when it derived `commandId` itself. */
        readonly derivedCommandId?: boolean;
        readonly legacyCommandId?: (sessionId: string) => string;
      },
    ) => Effect.Effect<PluginCommandResult, PluginCommandError>;
    readonly snapshot: (
      identity: DomainStore.DomainIdentity,
    ) => Effect.Effect<FeatureDomainSnapshot, DomainStore.DomainError>;
    readonly readCommitted: (
      input: DomainStore.DomainIdentity & {
        readonly afterCursor?: number;
        readonly limit?: number;
      },
    ) => Effect.Effect<ReadonlyArray<DomainStore.DomainObservation>, DomainStore.DomainError>;
    readonly watchTaskSources: DomainStore.DomainStore["Service"]["watchTaskSources"];
    readonly prepareTask: (
      claim: FeatureTaskClaim,
      worker?: { readonly checkout: string; readonly active: Effect.Effect<boolean> },
    ) => Effect.Effect<TaskPreparation, DomainStore.DomainError>;
    readonly completeTask: (
      input: TaskPreparation & {
        readonly claim: FeatureTaskClaim;
        readonly plan: FeatureDomainPlan;
        readonly allowThreadAdvance?: boolean;
      },
    ) => Effect.Effect<boolean, DomainStore.DomainError>;
  }
>()("t3/plugins/DomainCommit") {}

const isDomainError = Schema.is(DomainStore.DomainError);
const fail = (operation: string, reason: DomainStore.DomainError["reason"], cause?: unknown) =>
  new DomainStore.DomainError({ operation, reason, ...(cause === undefined ? {} : { cause }) });
const decodeRequest = Schema.decodeUnknownEffect(PluginCommandInput);
const decodeClaim = Schema.decodeUnknownEffect(FeatureTaskClaim);
const readPlan = (input: unknown, operation: "plan" | "complete-task") =>
  Result.try({
    try: () => DomainPlanner.copyPlan(input),
    catch: (cause) => fail(operation, "invalid-input", cause),
  });
const decodeJson = Schema.decodeUnknownEffect(PluginOperationJson);
const isRequestId = Schema.is(PluginCommandInput.fields.requestId);
const isCommandId = Schema.is(CommandId);
const isCommandError = Schema.is(PluginCommandError);
const MAX_VALIDATION_PROJECT_READS = 16;
const decodeRecordReferences = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ collectionId: Schema.String, key: Schema.String })).check(
    Schema.isMaxLength(MAX_VALIDATION_PROJECT_READS),
  ),
);
/** Erasing its own context sources is part of deleting a plugin's own data; nothing else is. */
const isDataPlan = (plan: { readonly intents?: FeatureDomainPlan["intents"] }) =>
  (plan.intents ?? []).every(({ type }) => type === "context-source.erase");
type DomainCommand = FeatureDomainImplementation["commands"][number];
const compileCommandCodecs = (command: DomainCommand) => ({
  input: Schema.decodeEffect(command.input),
  output: Schema.decodeEffect(command.output),
  error: Schema.encodeEffect(command.error),
});
const commandCodecs = new WeakMap<DomainCommand, ReturnType<typeof compileCommandCodecs>>();
const codecsFor = (command: DomainCommand) => {
  const current = commandCodecs.get(command);
  if (current !== undefined) return current;
  const compiled = compileCommandCodecs(command);
  commandCodecs.set(command, compiled);
  return compiled;
};
const compileStateCodec = (domain: FeatureDomainImplementation) =>
  Schema.decodeEffect(domain.state);
const stateCodecs = new WeakMap<
  FeatureDomainImplementation,
  ReturnType<typeof compileStateCodec>
>();
const stateCodecFor = (domain: FeatureDomainImplementation) => {
  const current = stateCodecs.get(domain);
  if (current !== undefined) return current;
  const compiled = compileStateCodec(domain);
  stateCodecs.set(domain, compiled);
  return compiled;
};

export const layer = Layer.effect(
  DomainCommit,
  Effect.gen(function* () {
    const registry = yield* DomainRegistry.DomainRegistry;
    const store = yield* DomainStore.DomainStore;
    const sink = yield* EventSink.EventSinkV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* environment.getEnvironmentId;
    const commandLocks = yield* KeyedLock.make<string>();

    const validateScope = Effect.fn("DomainCommit.validateScope")(function* (
      scope: PluginOperationScope,
    ) {
      if (scope.environmentId !== environmentId) return yield* fail("scope", "invalid-scope");
      const project = yield* projects
        .get(scope.projectId)
        .pipe(Effect.mapError((cause) => fail("scope", "storage", cause)));
      const thread = yield* threads
        .findThread(scope.threadId)
        .pipe(Effect.mapError((cause) => fail("scope", "storage", cause)));
      if (
        Option.isNone(project) ||
        thread === null ||
        thread.deletedAt !== null ||
        thread.projectId !== scope.projectId
      ) {
        return yield* fail("scope", "invalid-scope");
      }
      return thread;
    });
    const validateProject = Effect.fn("DomainCommit.validateProject")(function* (
      scope: PluginProjectScope,
    ) {
      if (scope.environmentId !== environmentId) return yield* fail("scope", "invalid-scope");
      const project = yield* projects
        .get(scope.projectId)
        .pipe(Effect.mapError((cause) => fail("scope", "storage", cause)));
      if (
        Option.isNone(project) ||
        project.value.deletedAt !== null ||
        project.value.archivedAt !== null
      )
        return yield* fail("scope", "invalid-scope");
    });
    const registrationFor = (pluginId: string, domainId: string) => {
      const registration = registry.get(pluginId, domainId);
      return registration === undefined
        ? Effect.fail(fail("registration", "unavailable"))
        : Effect.succeed(registration);
    };
    const readSnapshot = Effect.fn("DomainCommit.snapshot")(function* (
      identity: DomainStore.DomainIdentity,
    ) {
      yield* validateScope(identity.scope);
      const registration = registry.get(identity.pluginId, identity.domainId);
      if (registration === undefined) {
        const stored = yield* store.inspect(identity);
        if (stored === null) return yield* fail("snapshot", "unavailable");
        return DomainPlanner.freezeSnapshot(stored);
      }
      yield* store.prepare(identity, registration.domain, registration.isCurrent);
      const snapshot = yield* store.snapshot(identity, registration.domain);
      const frozen = yield* Effect.try({
        try: () => DomainPlanner.freezeSnapshot(snapshot),
        catch: (cause) => fail("snapshot", "incompatible", cause),
      });
      yield* stateCodecFor(registration.domain)(frozen.state).pipe(
        Effect.mapError((cause) => fail("snapshot", "incompatible", cause)),
      );
      return frozen;
    });
    const readSet = Effect.fn("DomainCommit.readSet")(function* (
      scope: PluginOperationScope,
      snapshot: FeatureDomainSnapshot,
    ) {
      const ids = [
        scope.threadId,
        ...snapshot.relations.map((relation) => relation.targetThreadId),
      ];
      return yield* store.coreRevisions(ids);
    });
    const extendReadSet = Effect.fn("DomainCommit.extendReadSet")(function* (
      scope: PluginOperationScope,
      revisions: ReadonlyArray<DomainStore.CoreRevision>,
      plan: FeatureDomainPlan,
    ) {
      const extra: ThreadId[] = [];
      for (const intent of plan.intents) {
        if (intent.type !== "relation.put") continue;
        if (intent.targetThreadId === scope.threadId) return yield* fail("plan", "invalid-input");
        yield* validateScope({ ...scope, threadId: intent.targetThreadId });
        if (!revisions.some((entry) => entry.threadId === intent.targetThreadId))
          extra.push(intent.targetThreadId);
      }
      return [...revisions, ...(yield* store.coreRevisions(extra))];
    });
    const compile = (input: DomainPlanner.DomainPlanInput) =>
      Effect.try({
        try: () => DomainPlanner.compile({ ...input, lookupDomain: registry.get }),
        catch: (cause) => fail("plan", "invalid-input", cause),
      });
    // Commands whose caller left while a stuck database held their COMMIT. They may still be saved.
    const unsettledCommands = new Set<string>();
    const commandKeyOf = (
      command: Pick<DomainStore.DomainWrite, "pluginId" | "domainId" | "commandId">,
    ) => DomainPlanner.stableId(command.pluginId, command.domainId, command.commandId);
    // The sink refuses a plugin that is no longer current right before COMMIT. Past that point
    // the write lands, so turning the plugin off waits for it, but not on a stuck database.
    const commitPlan = (
      plugin: Scope.Scope,
      compiled: DomainPlanner.CompiledDomainPlan<PluginInvocationScope>,
    ) =>
      leaveOnInterrupt(sink.commitFeatureCommand(compiled), (fiber) =>
        waitForCommit(
          plugin,
          Effect.asVoid(Fiber.await(fiber)),
          Effect.suspend(() => {
            const key = commandKeyOf(compiled.write);
            unsettledCommands.add(key);
            fiber.addObserver(() => unsettledCommands.delete(key));
            return Effect.logWarning("Plugin command or task ended before its commit settled", {
              pluginId: compiled.write.pluginId,
              commandId: compiled.write.commandId,
            });
          }),
        ),
      );
    const canonicalCommandKey = (request: PluginCommandInput) =>
      DomainPlanner.canonicalJson({
        pluginId: request.pluginId,
        domainId: request.domainId,
        // Older clients omitted the thread discriminator. Both forms name the same receipt.
        scope: {
          environmentId: request.scope.environmentId,
          ...(request.scope.type === "environment"
            ? { type: request.scope.type }
            : {
                projectId: request.scope.projectId,
                ...(request.scope.type === "project"
                  ? { type: request.scope.type }
                  : { threadId: request.scope.threadId }),
              }),
        },
        commandName: request.commandName,
        commandVersion: request.commandVersion,
        input: request.input,
        ...(request.expectedRevision === undefined
          ? {}
          : { expectedRevision: request.expectedRevision }),
      });

    const bindQuery = Effect.fn("DomainCommit.bindQuery")(function* (
      scope: PluginReadScope,
      registration: DomainRegistry.PinnedDomainRegistration,
      fence: DomainStore.CommandScopeFence,
      verifyCallback: Effect.Effect<void, DomainStore.DomainError>,
      markUnavailable: () => "unavailable",
    ) {
      const hostContext = yield* Effect.context<never>();
      const query = registration.getQueryWorker?.();
      const queryProjectWorker: FeatureDomainValidationInput["queryProjectWorker"] = Effect.fn(
        "DomainCommit.queryProjectWorker",
      )(
        function* (
          workerId: string,
          resourceId: string,
          input: typeof PluginOperationJson.Type,
          repositoryId?: string,
        ) {
          yield* verifyCallback;
          if (query === undefined) return yield* fail("validate", "unavailable");
          const value = yield* decodeJson(input);
          if (repositoryId !== undefined) {
            // Only a thread has registered repositories, and only its own can be named.
            const bind = registration.bindThreadRepositoryQuery;
            if (bind === undefined || scope.type === "project")
              return yield* fail("validate", "unavailable");
            const result = yield* bind({
              scope: {
                environmentId: scope.environmentId,
                projectId: scope.projectId,
                threadId: scope.threadId,
              },
              workspaceRoot: fence.projectRoot,
              worktreePath: fence.worktreePath,
              verifyScope: verifyCallback.pipe(
                Effect.tapError((cause) =>
                  Effect.logDebug("A repository read lost its command scope", { cause }),
                ),
                Effect.mapError(() => new FeatureServiceError({ reason: "unavailable" })),
              ),
            })(workerId, resourceId, value, repositoryId);
            yield* verifyCallback;
            return yield* decodeJson(result);
          }
          const result = yield* query(
            scope.projectId,
            fence.worktreePath,
            workerId,
            resourceId,
            value,
            undefined,
            verifyCallback,
          );
          yield* verifyCallback;
          return yield* decodeJson(result);
        },
        Effect.updateContext<never, never>(() => hostContext),
        Effect.mapError(markUnavailable),
      );
      return queryProjectWorker;
    });

    const validateCommand = Effect.fn("DomainCommit.validateCommand")(function* (
      validate: ValidatedFeatureDomainCommandHandler["validate"],
      command: unknown,
      scope: PluginReadScope,
      registration: DomainRegistry.PinnedDomainRegistration,
      fence: DomainStore.CommandScopeFence,
      sessionId: string,
    ) {
      const readRecord = registration.projectStorage?.reader.read;
      const projectStorageRevisions = new Map<string, number>();
      let projectReads = 0;
      let validationOpen = true;
      let validationFailed = false;
      const markUnavailable = () => {
        if (validationOpen) validationFailed = true;
        return "unavailable" as const;
      };
      const verifyScope = Effect.gen(function* () {
        if (!registration.isCurrent()) return yield* fail("validate", "unavailable");
        const current = yield* store.readCommandScopeFence(scope);
        if (!registration.isCurrent() || !Equal.equals(fence, current)) {
          return yield* fail("validate", "unavailable");
        }
      });
      const verifyCallback = Effect.gen(function* () {
        if (!validationOpen) return yield* fail("validate", "unavailable");
        yield* verifyScope;
        if (!validationOpen) return yield* fail("validate", "unavailable");
      });
      const hostContext = yield* Effect.context<never>();
      const queryProjectWorker = yield* bindQuery(
        scope,
        registration,
        fence,
        verifyCallback,
        markUnavailable,
      );
      const readProjectRecord =
        readRecord === undefined
          ? undefined
          : Effect.fn("DomainCommit.readProjectRecord")(
              function* (collectionId: string, key: string) {
                if (!validationOpen || projectReads >= MAX_VALIDATION_PROJECT_READS)
                  return yield* fail("validate", "unavailable");
                projectReads++;
                yield* verifyCallback;
                const result = yield* readRecord(collectionId, key).pipe(
                  Effect.provideService(FeatureServiceInvocation, {
                    scope: storageScope(scope),
                    principal: { sessionId },
                    pluginId: registration.pluginId,
                    consumerPluginId: registration.pluginId,
                  }),
                );
                yield* verifyCallback;
                // A later read cannot erase a revision the validator already relied on.
                const observed = projectStorageRevisions.get(collectionId) ?? result.revision;
                projectStorageRevisions.set(collectionId, Math.min(observed, result.revision));
                return result;
              },
              Effect.updateContext<never, never>(() => hostContext),
              Effect.mapError(markUnavailable),
            );
      yield* verifyScope;
      yield* Effect.suspend(() => {
        const effect = validate({
          command: DomainPlanner.freezeDecodedInput(command),
          queryProjectWorker,
          ...(readProjectRecord === undefined ? {} : { readProjectRecord }),
        });
        return Effect.isEffect(effect)
          ? effect
          : Effect.die(new TypeError("A feature validator must return an Effect."));
      }).pipe(
        Effect.updateContext<never, never>(hostTracingContext),
        Effect.mapError((reason) =>
          reason === "conflict" || reason === "unavailable"
            ? fail("validate", reason)
            : fail("validate", "internal"),
        ),
        Effect.catchDefect((cause) => Effect.fail(fail("validate", "internal", cause))),
        Effect.ensuring(
          Effect.sync(() => {
            validationOpen = false;
          }),
        ),
      );
      if (validationFailed) return yield* fail("validate", "unavailable");
      yield* verifyScope;
      return [...projectStorageRevisions].map(([collectionId, revision]) => ({
        collectionId,
        revision,
      }));
    });

    /** The records a command asked for, with their collections added to its revision fence. */
    const readRecords = Effect.fn("DomainCommit.readRecords")(function* (
      command: DomainCommand,
      input: unknown,
      scope: PluginInvocationScope,
      registration: DomainRegistry.PinnedDomainRegistration,
      sessionId: string,
      validated: ReadonlyArray<DomainStore.ProjectStorageRevision>,
    ) {
      const { reads } = command;
      if (reads === undefined) return { projectStorageRevisions: validated };
      const storage = registration.projectStorage?.reader;
      if (storage === undefined) return yield* fail("reads", "unavailable");
      const references = yield* Effect.try({
        try: () => reads(DomainPlanner.freezeDecodedInput(input)),
        catch: (cause) => fail("reads", "internal", cause),
      }).pipe(
        Effect.flatMap(decodeRecordReferences),
        Effect.mapError((cause) =>
          isDomainError(cause) ? cause : fail("reads", "internal", cause),
        ),
      );
      const records = yield* Effect.forEach(references, ({ collectionId, key }) =>
        storage.read(collectionId, key).pipe(
          Effect.provideService(FeatureServiceInvocation, {
            scope: storageScope(scope),
            principal: { sessionId },
            pluginId: registration.pluginId,
            consumerPluginId: registration.pluginId,
          }),
          Effect.mapError((cause) => fail("reads", "unavailable", cause)),
        ),
      );
      const revisions = new Map(validated.map((entry) => [entry.collectionId, entry.revision]));
      records.forEach(({ revision }, index) => {
        const { collectionId } = references[index]!;
        // Two different revisions cannot both be current, so the older one makes the commit retry.
        revisions.set(collectionId, Math.min(revisions.get(collectionId) ?? revision, revision));
      });
      return {
        records: Object.freeze(records),
        projectStorageRevisions: [...revisions].map(([collectionId, revision]) => ({
          collectionId,
          revision,
        })),
      };
    });

    const execute: DomainCommit["Service"]["execute"] = Effect.fn("DomainCommit.execute")(
      function* (input, principal, options) {
        const requestId = isRequestId(input.requestId) ? input.requestId : "invalid-request";
        const commandId = isCommandId(input.commandId)
          ? input.commandId
          : CommandId.make("invalid-command");
        const wireError = (code: PluginCommandError["code"], retryable = false) =>
          new PluginCommandError({ requestId, commandId, code, retryable });
        if (!principal.scopes.includes(AuthOrchestrationOperateScope))
          return yield* wireError("forbidden");
        const request = yield* decodeRequest(input).pipe(
          Effect.mapError(() => wireError("invalid-input")),
        );
        // A tool caller's ID is a hash of parts another session can see. Taking it first would
        // block that caller, and refusing it before the lookup does not reveal whether it is used.
        if (options?.derivedCommandId !== true && DomainPlanner.isStableId(request.commandId))
          return yield* wireError("command-conflict");
        const operation = Effect.gen(function* () {
          const { scope } = request;
          if (scope.type === "environment") {
            if (scope.environmentId !== environmentId) return yield* fail("scope", "invalid-scope");
          } else yield* scope.type === "project" ? validateProject(scope) : validateScope(scope);
          const wireInput = yield* Effect.try({
            try: () => DomainPlanner.copyCommandInput(request.input),
            catch: (cause) => fail("decode", "invalid-input", cause),
          });
          const commandKey = canonicalCommandKey({ ...request, input: wireInput });
          const fingerprint =
            options?.effects === "data"
              ? DomainPlanner.canonicalJson({ commandKey, effects: "data" })
              : commandKey;
          const savedResult = Effect.fn("DomainCommit.savedResult")(function* (replayed: boolean) {
            // Asked before the read, so a commit that settles in between is found by the read.
            const unsettled = unsettledCommands.has(commandKeyOf(request));
            const receipt = yield* store.replayReceipt({
              ...request,
              fingerprint,
              sessionId: principal.sessionId,
              ...(options?.legacyCommandId && { legacyCommandId: options.legacyCommandId }),
            });
            if (answersFromReceipt(receipt)) {
              const { value, revision } = receipt;
              return { requestId, commandId, value, revision, replayed };
            }
            // Clients report this as uncertain: the same command ID returns the saved result.
            return unsettled ? yield* wireError("cancelled", true) : null;
          });
          const previous = yield* savedResult(true);
          if (previous !== null) return previous;
          if (request.generation === null) return yield* wireError("unavailable");
          const registration = yield* registrationFor(request.pluginId, request.domainId);
          if (
            registration.releaseId !== request.releaseId ||
            registration.generation !== request.generation
          ) {
            return yield* fail("execute", "incompatible");
          }
          const command = registration.domain.commands.find(
            (entry) =>
              entry.localId === request.commandName && entry.version === request.commandVersion,
          );
          if (command === undefined) return yield* fail("execute", "incompatible");
          if (scope.threadId === undefined && request.expectedRevision !== undefined)
            return yield* fail("execute", "invalid-input");
          // After the receipt lookup: reading a saved result again changes nothing.
          if (refusesUnconfirmed(command.confirm, request.confirmed))
            return yield* new PluginCommandError({
              requestId,
              commandId,
              code: "forbidden",
              retryable: false,
              confirmationRequired: true,
            });
          if (
            "validate" in command &&
            (!principal.scopes.includes(AuthFilesystemReadScope) ||
              !principal.scopes.includes(AuthOrchestrationReadScope))
          ) {
            return yield* wireError("forbidden");
          }
          const codecs = codecsFor(command);
          const decodeInput = () =>
            codecs
              .input(wireInput)
              .pipe(Effect.mapError((cause) => fail("decode", "invalid-input", cause)));
          const decoded = yield* decodeInput();
          yield* store.install(request.pluginId, registration.domain.declaration);
          const logicalTime = DateTime.formatIso(yield* DateTime.now);
          const allocatedIds = DomainPlanner.allocateIds(
            DomainPlanner.stableId(request.pluginId, request.domainId, request.commandId),
          );
          const decide = Effect.fnUntraced(function* <Plan>(
            decision: () => Result.Result<unknown, unknown>,
            read: (plan: unknown) => Result.Result<Plan, DomainStore.DomainError>,
          ) {
            const decided = yield* Effect.try({
              try: () => {
                const result = decision();
                if (!Result.isResult(result))
                  throw new Error("A feature decision returned an invalid result.");
                return Result.map(result, read);
              },
              catch: (cause) => fail("decide", "internal", cause),
            });
            if (Result.isSuccess(decided)) return yield* Effect.fromResult(decided.success);
            const pluginError = yield* codecs.error(decided.failure).pipe(
              Effect.flatMap(decodeJson),
              Effect.mapError((cause) => fail("decide", "internal", cause)),
            );
            return yield* new PluginCommandError({
              requestId,
              commandId,
              code: "refused",
              retryable: false,
              pluginError,
            });
          });
          const checkOutput = (result: FeatureDomainPlan["result"]) =>
            codecs
              .output(result)
              .pipe(Effect.mapError((cause) => fail("plan", "invalid-input", cause)));
          /** The committed result, or undefined when the command should be decided again. */
          const commitAttempt = Effect.fnUntraced(function* (
            compiled: DomainPlanner.CompiledDomainPlan<PluginInvocationScope>,
            attempt: number,
          ) {
            const outcome = yield* Effect.result(commitPlan(registration.scope, compiled));
            if (Result.isSuccess(outcome))
              return {
                requestId,
                commandId,
                value: outcome.success.receipt.value,
                revision: outcome.success.receipt.revision,
                replayed: outcome.success.replayed,
              };
            if (
              outcome.failure.reason !== "conflict" ||
              request.expectedRevision !== undefined ||
              attempt === 2
            )
              return yield* outcome.failure;
          });
          const sender = Object.freeze({
            sessionId: principal.sessionId,
            ...(principal.callerThreadId && { threadId: principal.callerThreadId }),
          });
          const identity = {
            requestedByPerson: options?.requestedByPerson,
            commandId: request.commandId,
            commandName: request.commandName,
            commandVersion: request.commandVersion,
            fingerprint,
            logicalTime,
            sessionId: principal.sessionId,
          };
          const runThreadless = Effect.fnUntraced(function* (
            command: FeatureProjectCommandHandler | FeatureEnvironmentCommandHandler,
            requested: DomainPlanner.ThreadlessScope,
          ) {
            const scope = Object.freeze({ ...requested });
            for (let attempt = 0; attempt < 3; attempt++) {
              if (!registration.isCurrent()) return yield* fail("execute", "stale");
              const commandScopeFence =
                scope.type === "project" ? yield* store.readCommandScopeFence(scope) : undefined;
              let commandInput = attempt === 0 ? decoded : yield* decodeInput();
              let projectStorageRevisions: ReadonlyArray<DomainStore.ProjectStorageRevision> = [];
              if (
                "validate" in command &&
                command.validate !== undefined &&
                scope.type === "project" &&
                commandScopeFence !== undefined
              ) {
                projectStorageRevisions = yield* validateCommand(
                  command.validate,
                  commandInput,
                  scope,
                  registration,
                  commandScopeFence,
                  principal.sessionId,
                );
                commandInput = yield* decodeInput();
              }
              const read = yield* readRecords(
                command,
                commandInput,
                scope,
                registration,
                principal.sessionId,
                projectStorageRevisions,
              );
              const decision = {
                ...(read.records && { records: read.records }),
                command: DomainPlanner.freezeDecodedInput(commandInput),
                principal: sender,
                logicalTime,
                allocatedIds,
              };
              const copy = (read: (value: unknown) => FeatureProjectPlan) => (value: unknown) =>
                Result.try({
                  try: () => read(value),
                  catch: (cause) => fail("plan", "invalid-input", cause),
                });
              const plan =
                "decideProject" in command
                  ? scope.type === "project"
                    ? yield* decide(
                        () => command.decideProject({ ...decision, scope }),
                        copy(DomainPlanner.copyProjectPlan),
                      )
                    : yield* fail("execute", "invalid-scope")
                  : scope.type === "environment"
                    ? yield* decide(
                        () => command.decideEnvironment({ ...decision, scope }),
                        copy(DomainPlanner.copyEnvironmentPlan),
                      )
                    : yield* fail("execute", "invalid-scope");
              if (options?.effects === "data" && !isDataPlan(plan))
                return yield* wireError("forbidden");
              yield* checkOutput(plan.result);
              const compiled = yield* Effect.try({
                try: () =>
                  DomainPlanner.compileThreadless({
                    ...identity,
                    lookupDomain: registry.get,
                    registration,
                    scope,
                    projectStorageRevisions: read.projectStorageRevisions,
                    ...(commandScopeFence && { commandScopeFence }),
                    plan,
                  }),
                catch: (cause) => fail("plan", "invalid-input", cause),
              });
              const committed = yield* commitAttempt(compiled, attempt);
              if (committed !== undefined) return committed;
            }
            return yield* fail("execute", "conflict");
          });
          const runThread = Effect.fnUntraced(function* (
            command: Exclude<
              DomainCommand,
              FeatureProjectCommandHandler | FeatureEnvironmentCommandHandler
            >,
            scope: PluginOperationScope,
          ) {
            const validated = "decideValidated" in command ? command : undefined;
            for (let attempt = 0; attempt < 3; attempt++) {
              if (!registration.isCurrent()) return yield* fail("execute", "stale");
              const commandScopeFence =
                validated === undefined ? undefined : yield* store.readCommandScopeFence(scope);
              const snapshot = yield* readSnapshot({ ...request, scope });
              if (
                request.expectedRevision !== undefined &&
                request.expectedRevision !== snapshot.revision
              ) {
                return yield* fail("execute", "conflict");
              }
              const revisions = yield* readSet(scope, snapshot);
              const thread = yield* validateScope(scope);
              let commandInput = attempt === 0 ? decoded : yield* decodeInput();
              let projectStorageRevisions: ReadonlyArray<DomainStore.ProjectStorageRevision> = [];
              if (validated !== undefined && commandScopeFence !== undefined) {
                projectStorageRevisions = yield* validateCommand(
                  validated.validate,
                  commandInput,
                  scope,
                  registration,
                  commandScopeFence,
                  principal.sessionId,
                );
                // Codec transforms can return mutable values even after plain JSON is frozen.
                commandInput = yield* decodeInput();
              }
              const read = yield* readRecords(
                command,
                commandInput,
                scope,
                registration,
                principal.sessionId,
                projectStorageRevisions,
              );
              const plan = yield* decide(
                () => {
                  const decisionInput = {
                    ...(read.records && { records: read.records }),
                    command: DomainPlanner.freezeDecodedInput(commandInput),
                    principal: sender,
                    snapshot,
                    logicalTime,
                    allocatedIds,
                  };
                  return "decideValidated" in command
                    ? command.decideValidated(decisionInput)
                    : command.decide(decisionInput);
                },
                (value) => readPlan(value, "plan"),
              );
              if (options?.effects === "data" && (!isDataPlan(plan) || plan.jobs.length > 0))
                return yield* wireError("forbidden");
              yield* checkOutput(plan.result);
              const coreRevisions = yield* extendReadSet(scope, revisions, plan);
              const compiled = yield* compile({
                registration,
                snapshot,
                thread,
                coreRevisions,
                projectStorageRevisions: read.projectStorageRevisions,
                ...(commandScopeFence === undefined ? {} : { commandScopeFence }),
                ...identity,
                plan,
              });
              const committed = yield* commitAttempt(compiled, attempt);
              if (committed !== undefined) return committed;
            }
            return yield* fail("execute", "conflict");
          });
          const threadless = scope.type === "project" || scope.type === "environment";
          const run =
            "decideProject" in command || "decideEnvironment" in command
              ? threadless
                ? runThreadless(command, scope)
                : fail("execute", "invalid-scope")
              : threadless
                ? fail("execute", "invalid-scope")
                : runThread(command, scope);
          return yield* Effect.acquireUseRelease(
            Effect.forkIn(run, registration.scope),
            (fiber) =>
              Effect.gen(function* () {
                const exit = yield* Fiber.await(fiber);
                if (
                  Exit.isSuccess(exit) ||
                  !Cause.hasInterruptsOnly(exit.cause) ||
                  registration.isCurrent()
                )
                  return yield* exit;
                // The plugin turned off. Its command may have been saved just before.
                const saved = yield* savedResult(false);
                if (saved !== null) return saved;
                return yield* fail("execute", "stale");
              }),
            Fiber.interrupt,
          );
        });
        return yield* commandLocks
          .withLock(
            DomainPlanner.stableId(request.pluginId, request.domainId, request.commandId),
            operation,
          )
          .pipe(
            Effect.timeoutOrElse({
              duration: request.deadlineMs ?? PLUGIN_OPERATION_DEFAULT_DEADLINE_MS,
              orElse: () => Effect.fail(wireError("deadline", true)),
            }),
            Effect.mapError((error) => {
              if (isCommandError(error)) return error;
              if (!isDomainError(error)) return wireError("internal");
              const code =
                error.reason === "storage" || error.reason === "internal"
                  ? "internal"
                  : error.reason === "stale"
                    ? "unavailable"
                    : error.reason;
              return wireError(code, error.reason === "conflict");
            }),
          );
      },
    );

    const prepareTask: DomainCommit["Service"]["prepareTask"] = Effect.fn(
      "DomainCommit.prepareTask",
    )(function* (input, worker) {
      const claim = yield* decodeClaim(input).pipe(
        Effect.mapError((cause) => fail("prepare-task", "invalid-input", cause)),
      );
      const registration = yield* registrationFor(claim.pluginId, claim.domainId);
      if (registration.generation !== claim.generation) return yield* fail("prepare-task", "stale");
      // Finalization can enqueue the first task before any user command installs its domain.
      yield* store.install(claim.pluginId, registration.domain.declaration);
      yield* store.assertTaskSources(claim, claim.sources ?? []);
      const snapshot = yield* readSnapshot(claim);
      const commandScopeFence = yield* store.readCommandScopeFence(claim.scope, "include-archived");
      const authorized =
        worker !== undefined && worker.checkout === DomainPlanner.workerCheckout(commandScopeFence);
      const verify = Effect.gen(function* () {
        if (!authorized || !registration.isCurrent() || !(yield* worker.active))
          return yield* fail("worker", "unavailable");
        const current = yield* store.readCommandScopeFence(claim.scope);
        if (
          DomainPlanner.workerCheckout(current) !== worker.checkout ||
          !registration.isCurrent() ||
          !(yield* worker.active)
        )
          return yield* fail("worker", "unavailable");
      });
      return {
        snapshot,
        commandScopeFence,
        ...(authorized
          ? {
              queryProjectWorker: yield* bindQuery(
                claim.scope,
                registration,
                commandScopeFence,
                verify,
                () => "unavailable" as const,
              ),
            }
          : {}),
        logicalTime: DateTime.formatIso(yield* DateTime.now),
        allocatedIds: DomainPlanner.allocateIds(
          DomainPlanner.stableId(claim.taskId, claim.commandId),
        ),
        // A thread commit between the two reads must not make the task look out of date.
        coreRevisions: (yield* readSet(claim.scope, snapshot)).map((entry) =>
          entry.threadId === claim.scope.threadId
            ? { ...entry, revision: commandScopeFence.threadRevision }
            : entry,
        ),
      };
    });

    const completeTask: DomainCommit["Service"]["completeTask"] = Effect.fn(
      "DomainCommit.completeTask",
    )(function* (input) {
      const registration = registry.get(input.claim.pluginId, input.claim.domainId);
      if (registration === undefined || registration.generation !== input.claim.generation)
        return false;
      const plan = yield* Effect.fromResult(readPlan(input.plan, "complete-task"));
      const thread = yield* validateScope(input.claim.scope);
      const coreRevisions = yield* extendReadSet(input.claim.scope, input.coreRevisions, plan);
      const commandId = DomainPlanner.stableId(
        "task-result",
        input.claim.taskId,
        input.claim.commandId,
      );
      const compiled = yield* compile({
        registration,
        snapshot: input.snapshot,
        thread,
        coreRevisions,
        commandScopeFence: input.commandScopeFence,
        commandId,
        commandName: "task.complete",
        commandVersion: "1",
        fingerprint: commandId,
        logicalTime: input.logicalTime,
        plan,
        taskClaim: input.claim,
        allowThreadAdvance: input.allowThreadAdvance === true,
      });
      return yield* commitPlan(registration.scope, compiled).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) =>
            (error.reason === "stale" && error.operation !== "task-sources") ||
            (error.operation === "command-scope" && error.reason === "unavailable"),
          () => Effect.succeed(false),
        ),
      );
    });

    return DomainCommit.of({
      execute,
      snapshot: readSnapshot,
      watchTaskSources: store.watchTaskSources,
      prepareTask,
      completeTask,
      readCommitted: Effect.fn("DomainCommit.readCommitted")(function* (input) {
        yield* validateScope(input.scope);
        return yield* store.readCommitted(input);
      }),
    });
  }),
);
