import type { ThreadIssueKey } from "@t3tools/contracts/issue";
import {
  type PluginOperationJson,
  PluginOperationDeclaration,
  type PluginOperationScope,
} from "@t3tools/contracts/plugins";
import type { SourceControlFailureReason } from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { FeatureProviderSelection } from "./featureGeneration.ts";
import type { FeatureState } from "./featureState.ts";
import type {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "./featureProjectStorage.ts";

const Identifier = PluginOperationDeclaration.fields.version;

export const FeatureServiceToken = Schema.Struct({
  id: Identifier,
  version: Identifier,
  scope: Schema.Literals(["environment", "project", "thread"]),
  target: Schema.Literals(["node", "web", "native"]),
});
export type FeatureServiceToken = typeof FeatureServiceToken.Type;
export type FeatureServiceTarget = FeatureServiceToken["target"];

/** Feature releases carry no native artifact. A `NativePluginRelease` declares these services. */
export { NATIVE_SERVICE_TARGET_REFUSAL } from "./featureReleaseDeclarations.ts";

export const FeatureProvidedService = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  token: FeatureServiceToken,
});
export type FeatureProvidedService = typeof FeatureProvidedService.Type;

export const FeatureServiceDependency = Schema.Struct({
  ...FeatureProvidedService.fields,
  providers: Schema.NonEmptyArray(Identifier).check(Schema.isMaxLength(16)),
});
export type FeatureServiceDependency = typeof FeatureServiceDependency.Type;

export function featureServiceKey(token: FeatureServiceToken): string {
  return JSON.stringify([token.id, token.version, token.scope, token.target]);
}

export interface FeatureServiceDefinition<Input, Output, Error> extends FeatureServiceToken {
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
}

export function defineFeatureService<Input, Output, Error>(
  definition: FeatureServiceDefinition<Input, Output, Error>,
): FeatureServiceDefinition<Input, Output, Error> {
  return Object.freeze(definition);
}

export type FeatureServiceScope =
  | { readonly type: "environment"; readonly environmentId: PluginOperationScope["environmentId"] }
  | {
      readonly type: "project";
      readonly environmentId: PluginOperationScope["environmentId"];
      readonly projectId: PluginOperationScope["projectId"];
    }
  | ({ readonly type: "thread" } & PluginOperationScope);

/** One linked worktree. Its id is opaque, and is refused once that checkout is removed, replaced
 * or moved. */
export interface FeatureProjectWorktree {
  readonly id: string;
  /** The matching `readProjectRepositories` id. */
  readonly repositoryId: string;
  /** The checkout's folder name, for display. */
  readonly name: string;
  /** Null when HEAD is detached, or branchUnknown is set. */
  readonly branch: string | null;
  /** Git could not determine the branch. The worktree list is partial. */
  readonly branchUnknown?: true;
  /** Null before the first commit. */
  readonly head: string | null;
}

export interface FeatureProjectWorktrees {
  readonly worktrees: ReadonlyArray<FeatureProjectWorktree>;
  /** More worktrees exist than the host lists. */
  readonly truncated: boolean;
  /** A repository or worktree could not be read, so absence proves nothing. */
  readonly partial: boolean;
  readonly observedAt: string;
}

/** Names and sizes only. Hidden names, `node_modules`, links and names that look like credentials
 * are left out without notice, and so is every folder T3 records as another project's. */
export interface FeatureProjectFolder {
  /** Paths are relative to the project folder and use `/`. Files nearest the top come first. */
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
  /** Where the project's repositories sit in the folder. Their files are not listed here. */
  readonly repositories: ReadonlyArray<{
    readonly path: string;
    /** The matching `readProjectRepositories` id. */
    readonly repositoryId: string;
  }>;
  /** The host stopped at its limit of files, entries, depth or time. */
  readonly truncated: boolean;
  /** A folder or file this read covers could not be read, so absence proves nothing. */
  readonly partial: boolean;
  readonly observedAt: string;
}

export interface FeatureOpenPullRequest {
  readonly provider: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly state: "open";
  readonly isDraft: boolean;
  readonly author: string | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  /** The full head commit, or null when the host's list does not report one. */
  readonly headSha: string | null;
  readonly url: string;
  readonly updatedAt: string;
}

/** Repositories in the project folder that T3 records as another project's are left out without
 * notice. One stays when someone added it here, or another folder of the project is a clone of it. */
export interface FeatureOpenPullRequests {
  /** Most recently updated first. No link to a thread, branch or worktree is implied. */
  readonly pullRequests: ReadonlyArray<FeatureOpenPullRequest>;
  /** More open pull requests exist than are listed. */
  readonly truncated: boolean;
  /** Missing repositories or rows. `failed` includes unreadable or unproven checkouts. */
  readonly failures: ReadonlyArray<SourceControlFailureReason | "unsupported" | "failed">;
  /** When the code host was read for the oldest row, which may come from the host's cache.
   * Null when nothing is listed. */
  readonly observedAt: string | null;
}

export class FeatureServiceInvocation extends Context.Service<
  FeatureServiceInvocation,
  {
    readonly scope: FeatureServiceScope;
    /** Read from this activation's worker at the project root. The host chooses the checkout. */
    readonly queryProjectRoot?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureServiceError>;
    /** An id selects one checkout until replacement. The array carries `incomplete` when a
     * folder is missing or unproven. A scoped main folder with a failed proof keeps its name
     * and carries `checkoutUnavailable`. Its id cannot be queried, even after a repair. */
    readonly readProjectRepositories?: Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly checkoutUnavailable?: true;
      }> & {
        readonly incomplete?: boolean;
      },
      FeatureServiceError
    >;
    /** Read from this activation's worker in a listed repository. A host without this member
     * cannot select one, and `queryProjectRoot` never does. */
    readonly queryProjectRepository?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
      repositoryId: string,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureServiceError>;
    /** Git worktrees linked to the project's registered repositories, checked from both sides. Only
     * for project and local, non-descendant thread reads that declare `projectWorktrees`. Main checkouts and worktrees already
     * registered as repositories are left to `readProjectRepositories`. */
    readonly readProjectWorktrees?: Effect.Effect<FeatureProjectWorktrees, FeatureServiceError>;
    /** `queryProjectRepository` for a listed worktree. */
    readonly queryProjectWorktree?: (
      workerId: string,
      resourceId: string,
      input: typeof PluginOperationJson.Type,
      worktreeId: string,
    ) => Effect.Effect<typeof PluginOperationJson.Type, FeatureServiceError>;
    /** The project's own folder when no Git repository contains it. For operations that declare
     * `projectFolder`: project operations, and thread operations whose thread works in that folder
     * rather than a worktree. Unavailable for a checkout, which `queryProjectRoot` reads, and for
     * the user's home folder, the folders around it and application data. */
    readonly readProjectFolder?: Effect.Effect<FeatureProjectFolder, FeatureServiceError>;
    /** Only for project operations that declare `openPullRequests`. Uses the host's credentials,
     * cache and rate limits. */
    readonly readOpenPullRequests?: Effect.Effect<FeatureOpenPullRequests, FeatureServiceError>;
    /** Project-enabled choices for declared generation tasks. Listing does not dispatch a model.
     * Available during local project operations on hosts that support this read. */
    readonly generationModels?: Effect.Effect<
      ReadonlyArray<FeatureProviderSelection>,
      FeatureServiceError
    >;
    /** Available only during admitted project operations that declare open issue evidence. */
    readonly readOpenIssues?: Effect.Effect<
      {
        readonly issues: ReadonlyArray<
          ThreadIssueKey & {
            readonly displayKey: string;
            readonly title: string;
            readonly stateName: string;
          }
        >;
        readonly partial: boolean;
        readonly observedAt: string;
      },
      FeatureServiceError
    >;
    readonly principal:
      | { readonly sessionId: string }
      | { readonly runId: string }
      | { readonly workerId: string; readonly generation: string }
      | { readonly taskId: string; readonly commandId: string };
    readonly pluginId: string;
    readonly consumerPluginId: string;
  }
>()("@t3tools/plugin-api/featureServices/FeatureServiceInvocation") {}

export class FeatureServiceError extends Schema.TaggedError<
  FeatureServiceError,
  { readonly brand: unique symbol }
>()("FeatureServiceError", {
  /** `unproven-checkout`: this project's folder has a `.git` that points at a repository which does
   * not name the folder back. It lasts until someone repairs the folder, then a retry works. */
  reason: Schema.Literals([
    "undeclared",
    "unavailable",
    "unproven-checkout",
    "incompatible",
    "invalid-input",
    "invalid-output",
    "provider-error",
    "internal",
  ]),
  encodedError: Schema.optionalKey(Schema.Unknown),
}) {}

interface BoundService {
  readonly status: "bound";
  readonly provider: { readonly pluginId: string; readonly releaseId: string };
  readonly invoke: (
    input: unknown,
  ) => Effect.Effect<unknown, FeatureServiceError, FeatureServiceInvocation | Scope.Scope>;
  /** Whether the provider still serves this consumer. Absent on hosts that check it in `invoke`. */
  readonly isCurrent?: () => boolean;
}

export class FeatureServices extends Context.Service<
  FeatureServices,
  {
    readonly resolve: (
      localId: string,
      token: FeatureServiceToken,
    ) => Effect.Effect<BoundService | { readonly status: "absent" }, FeatureServiceError>;
  }
>()("@t3tools/plugin-api/featureServices") {}

export type FeatureServiceBinding<Input, Output, Error> =
  | { readonly status: "absent" }
  | {
      readonly status: "bound";
      readonly provider: BoundService["provider"];
      readonly invoke: (
        input: Input,
      ) => Effect.Effect<
        Output,
        Error | FeatureServiceError,
        FeatureServiceInvocation | Scope.Scope
      >;
    };

function compileConsumerService<Input, Output, Error>(
  definition: FeatureServiceDefinition<Input, Output, Error>,
) {
  return {
    encodeInput: Schema.encodeEffect(definition.input),
    decodeOutput: Schema.decodeUnknownEffect(definition.output),
    decodeError: Schema.decodeUnknownEffect(definition.error),
  };
}

/**
 * An optional service is `absent` until its provider has started, which can be after this plugin
 * activated. Resolve it where it is used rather than keeping the answer from `activate`.
 */
export const resolveFeatureService: <Input, Output, Error>(
  localId: string,
  definition: FeatureServiceDefinition<Input, Output, Error>,
) => Effect.Effect<
  FeatureServiceBinding<Input, Output, Error>,
  FeatureServiceError,
  FeatureServices
> = Effect.fn("FeatureServices.resolve")(function* <Input, Output, Error>(
  localId: string,
  definition: FeatureServiceDefinition<Input, Output, Error>,
) {
  const codecs = compileConsumerService(definition);
  const services = yield* FeatureServices;
  const binding = yield* services.resolve(localId, definition);
  if (binding.status === "absent") return binding;
  // Decoding a reply can take time, and its provider can be withdrawn meanwhile.
  const stillServed = Effect.suspend(() =>
    binding.isCurrent?.() === false
      ? Effect.fail(new FeatureServiceError({ reason: "unavailable" }))
      : Effect.void,
  );
  return Object.freeze({
    status: "bound" as const,
    provider: binding.provider,
    invoke: (input: Input) =>
      codecs.encodeInput(input).pipe(
        Effect.tapError((error) =>
          Effect.logDebug("featureServices invalid-input", {
            errorType: error instanceof Error ? error.name : typeof error,
          }),
        ),
        Effect.mapError(() => new FeatureServiceError({ reason: "invalid-input" })),
        Effect.flatMap(binding.invoke),
        Effect.flatMap((value) =>
          codecs.decodeOutput(value).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("featureServices invalid-output", {
                errorType: error instanceof Error ? error.name : typeof error,
              }),
            ),
            Effect.mapError(() => new FeatureServiceError({ reason: "invalid-output" })),
          ),
        ),
        Effect.tap(() => stillServed),
        Effect.catchTags({
          FeatureServiceError: (error) =>
            error.reason === "provider-error"
              ? codecs.decodeError(error.encodedError).pipe(
                  Effect.tapError((error) =>
                    Effect.logDebug("featureServices incompatible", {
                      errorType: error instanceof Error ? error.name : typeof error,
                    }),
                  ),
                  Effect.mapError(() => new FeatureServiceError({ reason: "incompatible" })),
                  Effect.flatMap((decoded) => Effect.andThen(stillServed, Effect.fail(decoded))),
                )
              : Effect.fail(error),
        }),
      ),
  });
});

export interface FeatureServiceImplementation extends FeatureProvidedService {
  readonly definition: FeatureServiceDefinition<unknown, unknown, unknown>;
  readonly acquire: Effect.Effect<
    (
      input: unknown,
    ) => Effect.Effect<
      unknown,
      unknown,
      FeatureServiceInvocation | FeatureProjectStorage | FeatureProjectStorageWriter | Scope.Scope
    >,
    unknown,
    | FeatureServices
    | FeatureState
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | Scope.Scope
  >;
}

export function implementFeatureService<Input, Output, Error>(input: {
  readonly localId: string;
  readonly definition: FeatureServiceDefinition<Input, Output, Error>;
  readonly acquire: Effect.Effect<
    (
      input: NoInfer<Input>,
    ) => Effect.Effect<
      NoInfer<Output>,
      NoInfer<Error> | FeatureServiceError,
      FeatureServiceInvocation | FeatureProjectStorage | FeatureProjectStorageWriter | Scope.Scope
    >,
    unknown,
    | FeatureServices
    | FeatureState
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | Scope.Scope
  >;
}): FeatureServiceImplementation {
  const { id, version, scope, target } = input.definition;
  return Object.freeze({
    localId: input.localId,
    token: Object.freeze({ id, version, scope, target }),
    definition: input.definition,
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Service acquisition failures are wrapped by the host before activation can publish.
    acquire: input.acquire.pipe(Effect.map((handle) => (value: unknown) => handle(value as Input))),
  });
}

const Codec = Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
  Schema.isSchema(value),
);
const decodeImplementation = Schema.decodeUnknownSync(
  Schema.Struct({
    ...FeatureProvidedService.fields,
    definition: Schema.Struct({
      ...FeatureServiceToken.fields,
      input: Codec,
      output: Codec,
      error: Codec,
    }),
    acquire: Schema.declare((value): value is FeatureServiceImplementation["acquire"] =>
      Effect.isEffect(value),
    ),
  }),
);

export function validateFeatureServiceImplementations(
  input: ReadonlyArray<unknown> | undefined,
  declarations: ReadonlyArray<FeatureProvidedService> | undefined,
  target: FeatureServiceTarget,
): ReadonlyArray<FeatureServiceImplementation> {
  const expected = declarations?.filter(({ token }) => token.target === target) ?? [];
  if ((input?.length ?? 0) !== expected.length)
    throw new Error("A feature exported a different provided service catalog.");
  const seen = new Set<string>();
  return Object.freeze(
    (input ?? []).map((value) => {
      const implementation = decodeImplementation(value);
      const declared = expected.find(({ localId }) => localId === implementation.localId);
      if (
        declared === undefined ||
        seen.has(implementation.localId) ||
        featureServiceKey(declared.token) !== featureServiceKey(implementation.token) ||
        featureServiceKey(declared.token) !== featureServiceKey(implementation.definition)
      )
        throw new Error("A feature exported an undeclared or incompatible service.");
      seen.add(implementation.localId);
      return Object.freeze({
        ...implementation,
        token: Object.freeze({ ...implementation.token }),
        definition: Object.freeze({ ...implementation.definition }),
      });
    }),
  );
}
