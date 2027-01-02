import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  PluginOperationJson,
  PluginOperationScope,
  type PluginEnvironmentScope,
  type PluginProjectScope,
} from "@t3tools/contracts/plugins";
import {
  PluginScreenCommandRequest,
  PluginScreenCommandResult,
  PluginScreenProblem,
} from "@t3tools/contracts/pluginScreens";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  ThreadPolicyActiveExecution,
  ThreadPolicyWorkTarget,
} from "@t3tools/contracts/threadPolicy";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { FeatureStateJson, FeatureStateMigrationDeclaration } from "./featureState.ts";
import type { FeatureGeneration } from "./featureGeneration.ts";
import type { FeatureEvidence } from "./featureEvidence.ts";
import {
  FeatureProjectStorageWrite,
  type FeatureProjectStorage,
  type FeatureProjectStorageRecord,
  type FeatureProjectStorageWriter,
} from "./featureProjectStorage.ts";
import type { FeatureResources } from "./featureResources.ts";
import type { FeatureServiceInvocation, FeatureServices } from "./featureServices.ts";

import {
  FeatureDomainCommandDeclaration,
  FeatureDomainDeclaration,
  FeatureDomainEventDeclaration,
  FeatureDomainIdentifier,
  FeatureTaskDeclaration,
  validateFeatureDomainDeclaration,
} from "./featureReleaseDeclarations.ts";

export {
  FeatureDomainCommandDeclaration,
  FeatureDomainDeclaration,
  FeatureDomainEventDeclaration,
  FeatureDomainIdentifier,
  FeatureTaskDeclaration,
  validateFeatureDomainDeclaration,
};
export {
  FEATURE_GENERATION_TASK_MAX_TIMEOUT_MS,
  FEATURE_TASK_MAX_TIMEOUT_MS,
  featureGenerationMaxTimeoutMs,
  featureTaskMaxTimeoutMs,
} from "./featureTaskLimits.ts";
export type FeatureDomainCommandDeclaration = typeof FeatureDomainCommandDeclaration.Type;
export type FeatureDomainEventDeclaration = typeof FeatureDomainEventDeclaration.Type;
export type FeatureTaskDeclaration = typeof FeatureTaskDeclaration.Type;
export type FeatureDomainDeclaration = typeof FeatureDomainDeclaration.Type;
const Version = FeatureDomainDeclaration.fields.stateVersion;
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const bounded = <S extends Schema.Top>(schema: S) =>
  Schema.Array(schema).check(Schema.isMaxLength(32));

/** Source revisions are always resolved within the installed plugin and the task's host scope. */
export const FeatureTaskSourceReference = Schema.Struct({
  domainId: FeatureDomainIdentifier,
  stateVersion: Version,
  revision: Version,
});
export type FeatureTaskSourceReference = typeof FeatureTaskSourceReference.Type;

export const FeatureTaskRequest = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Version,
  key: FeatureDomainIdentifier,
  serializationKey: FeatureDomainIdentifier,
  coalescingKey: Schema.optionalKey(FeatureDomainIdentifier),
  cancellationRoot: Schema.optionalKey(FeatureDomainIdentifier),
  sources: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureTaskSourceReference).check(Schema.isMaxLength(32)),
  ),
  payload: PluginOperationJson,
});
export type FeatureTaskRequest = typeof FeatureTaskRequest.Type;

export const FeatureDomainEvent = Schema.Struct({
  ...FeatureDomainEventDeclaration.fields,
  payload: PluginOperationJson,
});
export type FeatureDomainEvent = typeof FeatureDomainEvent.Type;

/**
 * Erases retained results of the commands whose project write produced `revision` of
 * `collectionId` in this project. Exact retries keep matching. Results stay replayable only
 * for the listed command versions; other retries fail with `erased`. Only user commands can erase.
 * The plan must write the same collection with an expected revision at least as high as `revision`.
 */
const ReceiptErasure = Schema.Struct({
  type: Schema.Literal("receipt.erase"),
  collectionId: FeatureProjectStorageWrite.fields.collectionId,
  revision: Version,
  retainResultFor: Schema.Array(FeatureDomainCommandDeclaration).check(Schema.isMaxLength(16)),
});
/**
 * Reset matching snapshots of another domain in this plugin and project to its initial state.
 * The target must declare the source collection and revision path. Only a user command
 * deleting from that collection and erasing the same revision's receipt can request this.
 */
const DerivedStateErasure = Schema.Struct({
  type: Schema.Literal("derived-state.erase"),
  domainId: FeatureDomainIdentifier,
  collectionId: FeatureProjectStorageWrite.fields.collectionId,
  revision: Version,
});
/** A user command can scrub this plugin’s source from existing project threads and block reuse there. */
const ContextSourceErasure = Schema.Struct({
  type: Schema.Literal("context-source.erase"),
  sourceId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)),
});

/**
 * Gives a thread of this project another turn, once per `key`, for a release that declares
 * `threadWake`. T3 queues it and names the plugin to the agent. It may also drop it: see "Wake a
 * thread" in the plugin author guide.
 */
export const ThreadWake = Schema.Struct({
  type: Schema.Literal("thread.wake"),
  threadId: ThreadId,
  key: FeatureDomainIdentifier,
  /** One line for the person, in the thread's timeline. */
  summary: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(200)),
  /** What the agent reads. */
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(8_192)),
});
export type ThreadWake = typeof ThreadWake.Type;

export const FeatureHostIntent = Schema.Union([
  ThreadWake,
  Schema.Struct({
    type: Schema.Literal("notice.publish"),
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384)),
  }),
  Schema.Struct({
    type: Schema.Literal("relation.put"),
    localId: FeatureDomainIdentifier,
    targetThreadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("relation.remove"),
    localId: FeatureDomainIdentifier,
  }),
  ReceiptErasure,
  DerivedStateErasure,
  ContextSourceErasure,
  Schema.Struct({
    type: Schema.Literal("work.cancel"),
    key: Schema.optionalKey(FeatureDomainIdentifier),
    root: Schema.optionalKey(FeatureDomainIdentifier),
  }),
  Schema.Struct({
    type: Schema.Literal("related-work.create"),
    key: FeatureDomainIdentifier,
    initialExecutionKey: Schema.optionalKey(FeatureDomainIdentifier),
    task: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(65_536)),
    title: Schema.optionalKey(
      Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
    ),
    modelSelection: Schema.optionalKey(ModelSelection),
    runtimeMode: Schema.optionalKey(RuntimeMode),
    interactionMode: Schema.optionalKey(ProviderInteractionMode),
  }),
  Schema.Struct({
    type: Schema.Literal("related-work.enqueue"),
    target: ThreadPolicyWorkTarget,
    key: FeatureDomainIdentifier,
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(65_536)),
  }),
  Schema.Struct({
    type: Schema.Literal("related-work.cancel"),
    target: ThreadPolicyWorkTarget,
    key: FeatureDomainIdentifier,
    runId: RunId,
  }),
  Schema.Struct({
    type: Schema.Literal("related-work.interrupt"),
    target: ThreadPolicyWorkTarget,
    key: FeatureDomainIdentifier,
    runId: RunId,
    ...ThreadPolicyActiveExecution.fields,
  }),
]);
export type FeatureHostIntent = typeof FeatureHostIntent.Type;

const projectWrites = Schema.NonEmptyArray(FeatureProjectStorageWrite).check(
  Schema.isMaxLength(16),
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 262_144,
    { message: "Project collection writes exceed the plan budget." },
  ),
);

export const FeatureDomainPlan = Schema.Struct({
  /** A thread command may queue jobs and save its receipt without changing the snapshot or its revision. */
  enqueueOnly: Schema.optionalKey(Schema.Literal(true)),
  state: FeatureStateJson,
  events: bounded(FeatureDomainEvent),
  intents: bounded(FeatureHostIntent),
  jobs: bounded(FeatureTaskRequest),
  result: PluginOperationJson,
  projectWrites: Schema.optionalKey(projectWrites),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 524_288,
    { message: "Feature domain plan exceeds the size limit." },
  ),
);
export type FeatureDomainPlan = typeof FeatureDomainPlan.Type;

/** A project command has no thread of its own, so it can only save, erase and wake a named thread. */
export const FeatureProjectPlan = Schema.Struct({
  result: PluginOperationJson,
  projectWrites: Schema.optionalKey(projectWrites),
  intents: Schema.optionalKey(
    bounded(Schema.Union([ReceiptErasure, DerivedStateErasure, ContextSourceErasure, ThreadWake])),
  ),
});
export type FeatureProjectPlan = typeof FeatureProjectPlan.Type;

/** An environment command saves to the environment's part of the plugin's collections, and no more. */
export const FeatureEnvironmentPlan = Schema.Struct({
  result: PluginOperationJson,
  writes: Schema.optionalKey(projectWrites),
});
export type FeatureEnvironmentPlan = typeof FeatureEnvironmentPlan.Type;

export const FeatureDomainRelation = Schema.Struct({
  localId: FeatureDomainIdentifier,
  targetThreadId: ThreadId,
});
export type FeatureDomainRelation = typeof FeatureDomainRelation.Type;

export const FeatureDomainSnapshot = Schema.Struct({
  pluginId: FeatureDomainIdentifier,
  domainId: FeatureDomainIdentifier,
  scope: PluginOperationScope,
  stateVersion: Version,
  revision: Revision,
  state: FeatureStateJson,
  relations: Schema.Array(FeatureDomainRelation),
});
export type FeatureDomainSnapshot = typeof FeatureDomainSnapshot.Type;

export const FeatureTaskClaim = Schema.Struct({
  taskId: FeatureDomainIdentifier,
  /** The command that enqueued this run. A task key may be reused after its outbox row is pruned. */
  commandId: Schema.String.check(Schema.isNonEmpty()),
  workerId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  /** A fresh lease even when deferral refunds an attempt to the same worker. */
  claimId: FeatureDomainIdentifier,
  attempt: Version,
  pluginId: FeatureDomainIdentifier,
  domainId: FeatureDomainIdentifier,
  generation: FeatureDomainIdentifier,
  scope: PluginOperationScope,
  sources: Schema.optionalKey(bounded(FeatureTaskSourceReference)),
});
export type FeatureTaskClaim = typeof FeatureTaskClaim.Type;

/** One stored record of this plugin that a command needs to decide, such as the one it edits. */
export interface FeatureRecordReference {
  readonly collectionId: string;
  readonly key: string;
}
export interface FeatureStoredRecord {
  /** The collection's revision, for `expectedRevision`. */
  readonly revision: number;
  readonly record: FeatureProjectStorageRecord | null;
}
export interface FeatureCommandOptions<Input> {
  /**
   * Up to 16 records of the command's own project or environment, given to `decide` in this order. If their
   * collections change before the commit, the host reads and decides again.
   */
  readonly reads?: (command: Input) => ReadonlyArray<FeatureRecordReference>;
}

/** Who sent a command. */
export interface FeatureCommandPrincipal {
  readonly sessionId: string;
  /**
   * The T3 thread whose agent called. Absent for a signed-in person, and also for a client outside
   * T3, so a missing value is no proof of a person.
   */
  readonly threadId?: ThreadId;
}

export interface FeatureDomainDecisionInput<Input = unknown> {
  /** What `reads` named. Absent without `reads`, and on a host that predates it. */
  readonly records?: ReadonlyArray<FeatureStoredRecord>;
  readonly command: Input;
  readonly principal?: FeatureCommandPrincipal;
  readonly snapshot: FeatureDomainSnapshot;
  readonly logicalTime: string;
  /**
   * IDs for what this decision creates. They have the form T3 reserves for its own command IDs, so a
   * client that sends one back as a `commandId` is refused.
   */
  readonly allocatedIds: ReadonlyArray<string>;
}

export interface FeatureProjectDecisionInput<Input = unknown> {
  readonly records?: ReadonlyArray<FeatureStoredRecord>;
  readonly command: Input;
  readonly principal: FeatureCommandPrincipal;
  readonly scope: PluginProjectScope;
  readonly logicalTime: string;
  /** As for a thread command. */
  readonly allocatedIds: ReadonlyArray<string>;
}

export interface FeatureEnvironmentDecisionInput<Input = unknown> extends Omit<
  FeatureProjectDecisionInput<Input>,
  "scope"
> {
  readonly scope: PluginEnvironmentScope;
}

export interface FeatureDomainCommandDefinition<
  Input,
  Output,
  Error,
> extends FeatureDomainCommandDeclaration {
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
}

export interface FeatureProjectCommandDefinition<
  Input,
  Output,
  Error,
> extends FeatureDomainCommandDefinition<Input, Output, Error> {
  readonly scope: "project";
}

export interface FeatureEnvironmentCommandDefinition<
  Input,
  Output,
  Error,
> extends FeatureDomainCommandDefinition<Input, Output, Error> {
  readonly scope: "environment";
}

export function defineFeatureCommand<Input, Output, Error>(
  definition: FeatureProjectCommandDefinition<Input, Output, Error>,
): FeatureProjectCommandDefinition<Input, Output, Error>;
export function defineFeatureCommand<Input, Output, Error>(
  definition: FeatureEnvironmentCommandDefinition<Input, Output, Error>,
): FeatureEnvironmentCommandDefinition<Input, Output, Error>;
export function defineFeatureCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
): FeatureDomainCommandDefinition<Input, Output, Error>;
export function defineFeatureCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
): FeatureDomainCommandDefinition<Input, Output, Error> {
  return Object.freeze(definition);
}

/** The change behind a `command` item of a screen. Pass it to the function for its scope. */
export function defineFeatureScreenCommand<
  const Declaration extends FeatureDomainCommandDeclaration & {
    readonly scope: "project" | "environment";
  },
>(definition: Declaration) {
  return Object.freeze({
    ...definition,
    input: PluginScreenCommandRequest,
    output: PluginScreenCommandResult,
    error: PluginScreenProblem,
  });
}

export interface FeatureDomainCommand<Input, Error>
  extends FeatureDomainCommandDefinition<Input, unknown, Error>, FeatureCommandOptions<Input> {
  readonly decide: (
    input: FeatureDomainDecisionInput<Input>,
  ) => Result.Result<FeatureDomainPlan, Error>;
}

export interface FeatureDomainCommandHandler
  extends FeatureDomainCommandDeclaration, FeatureCommandOptions<unknown> {
  readonly input: Schema.Codec<unknown, unknown>;
  readonly output: Schema.Codec<unknown, unknown>;
  readonly error: Schema.Codec<unknown, unknown>;
  readonly decide: (input: FeatureDomainDecisionInput) => Result.Result<FeatureDomainPlan, unknown>;
}

export interface FeatureDomainValidationInput<Input = unknown> {
  readonly command: Input;
  /**
   * `repositoryId` names a repository that T3 registers for the command's thread, as its thread reads list
   * them. Any other ID, and a project command, is unavailable. Without it the thread's checkout answers.
   */
  readonly queryProjectWorker: (
    workerId: string,
    resourceId: string,
    input: typeof PluginOperationJson.Type,
    repositoryId?: string,
  ) => Effect.Effect<typeof PluginOperationJson.Type, "unavailable">;
  readonly readProjectRecord?: (
    collectionId: string,
    key: string,
  ) => Effect.Effect<
    { readonly revision: number; readonly record: FeatureProjectStorageRecord | null },
    "unavailable"
  >;
}

type FeatureDomainValidator<Input> = (
  input: FeatureDomainValidationInput<Input>,
) => Effect.Effect<void, "conflict" | "unavailable">;

export interface ValidatedFeatureDomainCommandHandler extends Omit<
  FeatureDomainCommandHandler,
  "decide"
> {
  readonly validate: FeatureDomainValidator<unknown>;
  readonly decideValidated: FeatureDomainCommandHandler["decide"];
}

export interface FeatureProjectCommandHandler extends Omit<
  FeatureDomainCommandHandler,
  "decide" | "scope"
> {
  readonly scope: "project";
  readonly validate?: FeatureDomainValidator<unknown>;
  readonly decideProject: (
    input: FeatureProjectDecisionInput,
  ) => Result.Result<FeatureProjectPlan, unknown>;
}

export interface FeatureEnvironmentCommandHandler extends Omit<
  FeatureDomainCommandHandler,
  "decide" | "scope"
> {
  readonly scope: "environment";
  readonly decideEnvironment: (
    input: FeatureEnvironmentDecisionInput,
  ) => Result.Result<FeatureEnvironmentPlan, unknown>;
}

const erasedReads = <Input>(reads: FeatureCommandOptions<Input>["reads"] | undefined) =>
  reads && { reads: (command: unknown) => reads(command as Input) };

export function defineFeatureDomainCommand<Input, Error>({
  reads,
  ...command
}: FeatureDomainCommand<Input, Error>): FeatureDomainCommandHandler {
  return Object.freeze({
    ...command,
    ...erasedReads(reads),
    decide: (input: FeatureDomainDecisionInput) =>
      command.decide({ ...input, command: input.command as Input }),
  });
}

export function implementFeatureDomainCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
  decide: (input: FeatureDomainDecisionInput<Input>) => Result.Result<FeatureDomainPlan, Error>,
  options: FeatureCommandOptions<Input> = {},
): FeatureDomainCommandHandler {
  return defineFeatureDomainCommand({ ...definition, ...options, decide });
}

export function implementValidatedFeatureDomainCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
  validate: FeatureDomainValidator<Input>,
  decide: (input: FeatureDomainDecisionInput<Input>) => Result.Result<FeatureDomainPlan, Error>,
  options: FeatureCommandOptions<Input> = {},
): ValidatedFeatureDomainCommandHandler {
  const { localId, version, confirm, input, output, error } = definition;
  return Object.freeze({
    localId,
    version,
    ...(confirm && { confirm }),
    input,
    output,
    error,
    ...erasedReads(options.reads),
    validate: (input: FeatureDomainValidationInput) =>
      validate({ ...input, command: input.command as Input }),
    // Older hosts require a decide function and must reject a command that needs validation.
    decideValidated: (input: FeatureDomainDecisionInput) =>
      decide({ ...input, command: input.command as Input }),
  });
}

/**
 * A command that a project page, a thread's agent or an outside client can run in a project without
 * a thread. It keeps no domain state: records and their revisions live in project collections.
 * The host commits the writes with the receipt, so a retry with the same command ID saves once.
 */
export function implementFeatureProjectCommand<Input, Output, Error>(
  definition: FeatureProjectCommandDefinition<Input, Output, Error>,
  decide: (input: FeatureProjectDecisionInput<Input>) => Result.Result<FeatureProjectPlan, Error>,
  /** Reads run at the project root. The caller then also needs to read threads and files. */
  validate?: FeatureDomainValidator<Input>,
  options: FeatureCommandOptions<Input> = {},
): FeatureProjectCommandHandler {
  const { localId, version, scope, confirm, input, output, error } = definition;
  return Object.freeze({
    localId,
    version,
    scope,
    ...(confirm && { confirm }),
    input,
    output,
    error,
    ...erasedReads(options.reads),
    ...(validate && {
      validate: (input: FeatureDomainValidationInput) =>
        validate({ ...input, command: input.command as Input }),
    }),
    decideProject: (input: FeatureProjectDecisionInput) =>
      decide({ ...input, command: input.command as Input }),
  });
}

/**
 * A command for the whole environment, without a project or a thread. It saves to the environment's
 * own part of the plugin's collections, which no project shares. As for a project command, the host
 * commits the writes with the receipt, so a retry with the same command ID saves once.
 */
export function implementFeatureEnvironmentCommand<Input, Output, Error>(
  definition: FeatureEnvironmentCommandDefinition<Input, Output, Error>,
  decide: (
    input: FeatureEnvironmentDecisionInput<Input>,
  ) => Result.Result<FeatureEnvironmentPlan, Error>,
  options: FeatureCommandOptions<Input> = {},
): FeatureEnvironmentCommandHandler {
  const { localId, version, scope, confirm, input, output, error } = definition;
  return Object.freeze({
    localId,
    version,
    scope,
    ...(confirm && { confirm }),
    input,
    output,
    error,
    ...erasedReads(options.reads),
    decideEnvironment: (input: FeatureEnvironmentDecisionInput) =>
      decide({ ...input, command: input.command as Input }),
  });
}

export class FeatureTaskContext extends Context.Service<
  FeatureTaskContext,
  {
    readonly claim: FeatureTaskClaim;
    readonly snapshot: FeatureDomainSnapshot;
    readonly logicalTime: string;
    readonly allocatedIds: ReadonlyArray<string>;
    /** Available only to a direct job of a validated command in its original checkout. */
    readonly queryProjectWorker?: FeatureDomainValidationInput["queryProjectWorker"];
    /**
     * A data-only task can start one new read of its own thread after slow work.
     * On true, discard prior thread evidence and verify all inputs again before returning
     * a plan. Host intents and follow-up jobs are disallowed after a successful refresh.
     * Domain, project, checkout, claim, source and related-thread guards still apply at settlement.
     */
    readonly beginThreadRevalidation?: Effect.Effect<boolean>;
  }
>()("@t3tools/plugin-api/featureDomain/FeatureTaskContext") {}

export interface FeatureTaskDefinition<Input, Error> extends FeatureTaskDeclaration {
  readonly payload: Schema.Codec<Input, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
  readonly run: (
    payload: Input,
  ) => Effect.Effect<
    FeatureDomainPlan,
    Error,
    | FeatureTaskContext
    | FeatureGeneration
    | FeatureEvidence
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | FeatureResources
    | FeatureServices
    | FeatureServiceInvocation
    | Scope.Scope
  >;
}

export interface FeatureTaskHandler extends FeatureTaskDeclaration {
  readonly payload: Schema.Codec<unknown, unknown>;
  readonly error: Schema.Codec<unknown, unknown>;
  readonly run: (
    payload: unknown,
  ) => Effect.Effect<
    FeatureDomainPlan,
    unknown,
    | FeatureTaskContext
    | FeatureGeneration
    | FeatureEvidence
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | FeatureResources
    | FeatureServices
    | FeatureServiceInvocation
    | Scope.Scope
  >;
}

export function defineFeatureTask<Input, Error>(
  task: FeatureTaskDefinition<Input, Error>,
): FeatureTaskHandler {
  return Object.freeze({ ...task, run: (payload: unknown) => task.run(payload as Input) });
}

export interface FeatureDomainEventDefinition extends FeatureDomainEventDeclaration {
  readonly payload: Schema.Codec<unknown, unknown>;
}

const ProjectDerivation = Schema.Struct({
  collectionId: FeatureProjectStorageWrite.fields.collectionId,
  revisionPath: Schema.NonEmptyArray(
    Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)),
  ).check(Schema.isMaxLength(16)),
});

export interface FeatureDomainImplementation {
  /** Object keys from the state root to the source revision. Absent for states without a source. */
  readonly projectDerivation?: typeof ProjectDerivation.Type;
  readonly declaration: FeatureDomainDeclaration;
  readonly state: Schema.Codec<unknown, unknown>;
  readonly initialState: FeatureStateJson;
  readonly commands: ReadonlyArray<
    | FeatureDomainCommandHandler
    | ValidatedFeatureDomainCommandHandler
    | FeatureProjectCommandHandler
    | FeatureEnvironmentCommandHandler
  >;
  readonly events: ReadonlyArray<FeatureDomainEventDefinition>;
  readonly tasks: ReadonlyArray<FeatureTaskHandler>;
  readonly migrations?: ReadonlyArray<FeatureDomainMigration>;
}

/** A pure state conversion. The host validates and commits it only if its source revision is current. */
export interface FeatureDomainMigration extends FeatureStateMigrationDeclaration {
  readonly migrate: (state: FeatureStateJson) => Result.Result<unknown, unknown>;
}

const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(value),
);
const CommandCodecs = {
  ...FeatureDomainCommandDeclaration.fields,
  scope: Schema.optionalKey(Schema.Never),
  reads: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureDomainCommandHandler["reads"]> =>
      Predicate.isFunction(value),
    ),
  ),
  input: Codec,
  output: Codec,
  error: Codec,
};
const Validate = Schema.declare((value): value is FeatureDomainValidator<unknown> =>
  Predicate.isFunction(value),
);
const Decide = Schema.declare((value): value is FeatureDomainCommandHandler["decide"] =>
  Predicate.isFunction(value),
);
const Implementation = Schema.Struct({
  projectDerivation: Schema.optionalKey(ProjectDerivation),
  declaration: FeatureDomainDeclaration,
  state: Codec,
  initialState: FeatureStateJson,
  commands: Schema.Array(
    Schema.Union([
      Schema.Struct({
        ...CommandCodecs,
        decide: Schema.optionalKey(Schema.Never),
        validate: Validate,
        decideValidated: Decide,
      }),
      Schema.Struct({
        ...CommandCodecs,
        scope: Schema.Literal("project"),
        decide: Schema.optionalKey(Schema.Never),
        decideValidated: Schema.optionalKey(Schema.Never),
        validate: Schema.optionalKey(Validate),
        decideProject: Schema.declare(
          (value): value is FeatureProjectCommandHandler["decideProject"] =>
            Predicate.isFunction(value),
        ),
      }),
      Schema.Struct({
        ...CommandCodecs,
        scope: Schema.Literal("environment"),
        decide: Schema.optionalKey(Schema.Never),
        decideValidated: Schema.optionalKey(Schema.Never),
        validate: Schema.optionalKey(Schema.Never),
        decideEnvironment: Schema.declare(
          (value): value is FeatureEnvironmentCommandHandler["decideEnvironment"] =>
            Predicate.isFunction(value),
        ),
      }),
      Schema.Struct({
        ...CommandCodecs,
        validate: Schema.optionalKey(Schema.Never),
        decideValidated: Schema.optionalKey(Schema.Never),
        decide: Decide,
      }),
    ]),
  ),
  events: Schema.Array(Schema.Struct({ ...FeatureDomainEventDeclaration.fields, payload: Codec })),
  tasks: Schema.Array(
    Schema.Struct({
      ...FeatureTaskDeclaration.fields,
      payload: Codec,
      error: Codec,
      run: Schema.declare((value): value is FeatureTaskHandler["run"] =>
        Predicate.isFunction(value),
      ),
    }),
  ),
  migrations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...FeatureStateMigrationDeclaration.fields,
        migrate: Schema.declare((value): value is FeatureDomainMigration["migrate"] =>
          Predicate.isFunction(value),
        ),
      }),
    ),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation);
const encodeDeclaration = Schema.encodeSync(FeatureDomainDeclaration);

export function validateFeatureDomainImplementation(
  input: unknown,
  declaration: FeatureDomainDeclaration,
): FeatureDomainImplementation {
  validateFeatureDomainDeclaration(declaration);
  const implementation = decodeImplementation(input);
  if (
    JSON.stringify(encodeDeclaration(implementation.declaration)) !==
    JSON.stringify(encodeDeclaration(declaration))
  ) {
    throw new Error("Feature domain implementation differs from its release declaration.");
  }
  const catalogs = [
    [implementation.commands, declaration.commands, FeatureDomainCommandDeclaration],
    [implementation.events, declaration.events, FeatureDomainEventDeclaration],
    [implementation.tasks, declaration.tasks, FeatureTaskDeclaration],
  ] as const;
  for (const [actual, expected, schema] of catalogs) {
    const encode = Schema.decodeUnknownSync(schema);
    if (
      actual.length !== expected.length ||
      new Set(actual.map((entry) => entry.localId)).size !== actual.length ||
      actual.some((entry) => {
        const declared = expected.find((candidate) => candidate.localId === entry.localId);
        return declared === undefined || JSON.stringify(encode(entry)) !== JSON.stringify(declared);
      })
    ) {
      throw new Error("A feature domain exported an undeclared or incompatible contribution.");
    }
  }
  const decodeInitialState = Schema.decodeSync(implementation.state);
  decodeInitialState(implementation.initialState);
  const migrations = implementation.migrations ?? [];
  const expected = declaration.migrations ?? [];
  if (
    migrations.length !== expected.length ||
    migrations.some((actual, index) => {
      const planned = expected[index]!;
      return (
        actual.id !== planned.id ||
        actual.checksum !== planned.checksum ||
        actual.fromVersion !== planned.fromVersion ||
        actual.toVersion !== planned.toVersion
      );
    })
  )
    throw new Error("Mutable domain implementation has a different migration history.");
  return implementation;
}
