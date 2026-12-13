import {
  ModelSelection,
  PluginOperationJson,
  PluginOperationScope,
  ProviderInteractionMode,
  RuntimeMode,
  RunId,
  ThreadId,
  ThreadPolicyActiveExecution,
  ThreadPolicyWorkTarget,
} from "@t3tools/contracts";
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

export const FeatureDomainIdentifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/),
);
const Version = Schema.Int.check(Schema.isGreaterThan(0));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const bounded = <S extends Schema.Top>(schema: S) =>
  Schema.Array(schema).check(Schema.isMaxLength(32));

export const FeatureDomainCommandDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: FeatureDomainIdentifier,
});
export type FeatureDomainCommandDeclaration = typeof FeatureDomainCommandDeclaration.Type;

export const FeatureDomainEventDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Version,
});
export type FeatureDomainEventDeclaration = typeof FeatureDomainEventDeclaration.Type;

export const FeatureTaskDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Version,
  lane: Schema.Literals(["maintenance", "turn"]),
  resourceClass: Schema.optionalKey(Schema.Literals(["general", "cpu", "network", "generation"])),
  coalescing: Schema.optionalKey(Schema.Literals(["none", "latest"])),
  cancellation: Schema.optionalKey(Schema.Literals(["thread", "root"])),
  sources: Schema.optionalKey(Schema.Literal("domain-revisions")),
  recovery: Schema.Literals(["replay-safe", "process-bound"]),
  maxAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30_000 })),
  retryDelayMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 })),
});
export type FeatureTaskDeclaration = typeof FeatureTaskDeclaration.Type;

export const FeatureDomainDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  stateVersion: Version,
  commands: bounded(FeatureDomainCommandDeclaration),
  events: bounded(FeatureDomainEventDeclaration),
  tasks: bounded(FeatureTaskDeclaration),
  migrations: Schema.optionalKey(bounded(FeatureStateMigrationDeclaration)),
});
export type FeatureDomainDeclaration = typeof FeatureDomainDeclaration.Type;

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

export const FeatureHostIntent = Schema.Union([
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
  /**
   * Erases retained results of the commands whose project write produced `revision` of
   * `collectionId` in this project. Exact retries keep matching. Results stay replayable only
   * for the listed command versions; other retries fail with `erased`. Only user commands can erase.
   * The plan must write the same collection with an expected revision at least as high as `revision`.
   */
  Schema.Struct({
    type: Schema.Literal("receipt.erase"),
    collectionId: FeatureProjectStorageWrite.fields.collectionId,
    revision: Version,
    retainResultFor: Schema.Array(FeatureDomainCommandDeclaration).check(Schema.isMaxLength(16)),
  }),
  /**
   * Reset matching snapshots of another domain in this plugin and project to its initial state.
   * The target must declare the source collection and revision path. Only a user command
   * deleting from that collection and erasing the same revision's receipt can request this.
   */
  Schema.Struct({
    type: Schema.Literal("derived-state.erase"),
    domainId: FeatureDomainIdentifier,
    collectionId: FeatureProjectStorageWrite.fields.collectionId,
    revision: Version,
  }),
  /** A user command can scrub this plugin’s source from existing project threads and block reuse there. */
  Schema.Struct({
    type: Schema.Literal("context-source.erase"),
    sourceId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)),
  }),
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

export const FeatureDomainPlan = Schema.Struct({
  state: FeatureStateJson,
  events: bounded(FeatureDomainEvent),
  intents: bounded(FeatureHostIntent),
  jobs: bounded(FeatureTaskRequest),
  result: PluginOperationJson,
  projectWrites: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectStorageWrite).check(
      Schema.isMaxLength(16),
      Schema.makeFilter(
        (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 262_144,
        { message: "Project collection writes exceed the plan budget." },
      ),
    ),
  ),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 524_288,
    { message: "Feature domain plan exceeds the size limit." },
  ),
);
export type FeatureDomainPlan = typeof FeatureDomainPlan.Type;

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
  attempt: Version,
  pluginId: FeatureDomainIdentifier,
  domainId: FeatureDomainIdentifier,
  generation: FeatureDomainIdentifier,
  scope: PluginOperationScope,
  sources: Schema.optionalKey(bounded(FeatureTaskSourceReference)),
});
export type FeatureTaskClaim = typeof FeatureTaskClaim.Type;

export interface FeatureDomainDecisionInput<Input = unknown> {
  readonly command: Input;
  readonly principal?: { readonly sessionId: string };
  readonly snapshot: FeatureDomainSnapshot;
  readonly logicalTime: string;
  readonly allocatedIds: ReadonlyArray<string>;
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

export function defineFeatureCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
): FeatureDomainCommandDefinition<Input, Output, Error> {
  return Object.freeze(definition);
}

export interface FeatureDomainCommand<Input, Error> extends FeatureDomainCommandDefinition<
  Input,
  unknown,
  Error
> {
  readonly decide: (
    input: FeatureDomainDecisionInput<Input>,
  ) => Result.Result<FeatureDomainPlan, Error>;
}

export interface FeatureDomainCommandHandler extends FeatureDomainCommandDeclaration {
  readonly input: Schema.Codec<unknown, unknown>;
  readonly output: Schema.Codec<unknown, unknown>;
  readonly error: Schema.Codec<unknown, unknown>;
  readonly decide: (input: FeatureDomainDecisionInput) => Result.Result<FeatureDomainPlan, unknown>;
}

export interface FeatureDomainValidationInput<Input = unknown> {
  readonly command: Input;
  readonly queryProjectWorker: (
    workerId: string,
    resourceId: string,
    input: typeof PluginOperationJson.Type,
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

export function defineFeatureDomainCommand<Input, Error>(
  command: FeatureDomainCommand<Input, Error>,
): FeatureDomainCommandHandler {
  return Object.freeze({
    ...command,
    decide: (input: FeatureDomainDecisionInput) =>
      command.decide({ ...input, command: input.command as Input }),
  });
}

export function implementFeatureDomainCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
  decide: (input: FeatureDomainDecisionInput<Input>) => Result.Result<FeatureDomainPlan, Error>,
): FeatureDomainCommandHandler {
  return defineFeatureDomainCommand({ ...definition, decide });
}

export function implementValidatedFeatureDomainCommand<Input, Output, Error>(
  definition: FeatureDomainCommandDefinition<Input, Output, Error>,
  validate: FeatureDomainValidator<Input>,
  decide: (input: FeatureDomainDecisionInput<Input>) => Result.Result<FeatureDomainPlan, Error>,
): ValidatedFeatureDomainCommandHandler {
  const { localId, version, input, output, error } = definition;
  return Object.freeze({
    localId,
    version,
    input,
    output,
    error,
    validate: (input: FeatureDomainValidationInput) =>
      validate({ ...input, command: input.command as Input }),
    // Older hosts require a decide function and must reject a command that needs validation.
    decideValidated: (input: FeatureDomainDecisionInput) =>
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
     * Domain, project, checkout, claim and source guards still apply at settlement.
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
    FeatureDomainCommandHandler | ValidatedFeatureDomainCommandHandler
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
  input: Codec,
  output: Codec,
  error: Codec,
};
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
        validate: Schema.declare((value): value is FeatureDomainValidator<unknown> =>
          Predicate.isFunction(value),
        ),
        decideValidated: Decide,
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
const decodeDeclaration = Schema.decodeSync(FeatureDomainDeclaration);
const decodeImplementation = Schema.decodeUnknownSync(Implementation);
const encodeDeclaration = Schema.encodeSync(FeatureDomainDeclaration);

export function validateFeatureDomainDeclaration(declaration: FeatureDomainDeclaration): void {
  decodeDeclaration(declaration);
  for (const entries of [declaration.commands, declaration.events, declaration.tasks]) {
    if (new Set(entries.map((entry) => entry.localId)).size !== entries.length) {
      throw new Error("A feature domain declares a contribution more than once.");
    }
  }
  if (declaration.migrations !== undefined) {
    const ids = new Set<string>();
    for (const [index, migration] of declaration.migrations.entries()) {
      if (
        migration.fromVersion !== index + 1 ||
        migration.toVersion !== index + 2 ||
        ids.has(migration.id)
      )
        throw new Error(
          "Mutable domain migrations must be unique and contiguous from state version one.",
        );
      ids.add(migration.id);
    }
    if (declaration.migrations.length !== declaration.stateVersion - 1)
      throw new Error("Mutable domain migration history must reach its declared state version.");
  }
}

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
