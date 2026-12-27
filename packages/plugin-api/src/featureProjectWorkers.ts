import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginOperationDeclaration, PluginOperationJson } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import { FeatureResourceDeclaration, type FeatureResourceError } from "./featureResources.ts";
import {
  FeatureProjectEvidenceDeclaration,
  type FeatureProjectEvidence,
} from "./featureEvidence.ts";
import type {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "./featureProjectStorage.ts";
import type { FeatureServices, FeatureServiceInvocation } from "./featureServices.ts";
import type { FeatureState } from "./featureState.ts";

export const FeatureProjectWorkerResource = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  kind: Schema.Literals(["data", "node-worker", "native-worker"]),
  /** Keep stdin open after the launch envelope for correlated, sequential operation requests. */
  protocol: Schema.optionalKey(Schema.Literal("query-v1")),
  path: FeatureResourceDeclaration.fields.path,
  sha256: FeatureResourceDeclaration.fields.sha256,
  /** Stage verified gzip data under its path with the .gz suffix removed. */
  gzip: Schema.optionalKey(
    Schema.Struct({
      size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 201_326_592 })),
      sha256: FeatureResourceDeclaration.fields.sha256,
    }),
  ),
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 67_108_864 })),
  platforms: FeatureResourceDeclaration.fields.platforms,
  architectures: FeatureResourceDeclaration.fields.architectures,
  maxInputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  maxFrameBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
});
export type FeatureProjectWorkerResource = typeof FeatureProjectWorkerResource.Type;

export const FeatureProjectWorkerDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  evidence: Schema.optionalKey(FeatureProjectEvidenceDeclaration),
  restart: Schema.optionalKey(
    Schema.Struct({
      attempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
      delayMs: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30_000 })),
    }),
  ),
  resources: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectWorkerResource).check(Schema.isMaxLength(64)),
  ),
});
export type FeatureProjectWorkerDeclaration = typeof FeatureProjectWorkerDeclaration.Type;

const threadPage = {
  afterThreadId: Schema.optionalKey(ThreadId),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))),
};
export const FeatureProjectWorktreeQuery = Schema.Struct({
  ...threadPage,
  checkouts: Schema.optionalKey(Schema.Literal(true)),
});
export type FeatureProjectWorktreeQuery = typeof FeatureProjectWorktreeQuery.Type;

/** The same threads in the same order, without reading any checkout from disk. */
export const FeatureProjectMemberQuery = Schema.Struct({
  ...threadPage,
  checkouts: Schema.Literal(false),
});
export type FeatureProjectMemberQuery = typeof FeatureProjectMemberQuery.Type;

export interface FeatureProjectRepository {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly checkoutUnavailable?: true;
}

export interface FeatureProjectRepositoryCheckout {
  readonly repositoryId: string;
  readonly checkout: string;
}

export interface FeatureProjectWorktreePage {
  readonly items: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly worktreePath: string | null;
    readonly branch: string | null;
    readonly archived: boolean;
    /** The thread remains in the project, but its checkout is missing or withheld.
     * Null paths on these rows never select the project root. */
    readonly checkoutUnavailable?: true;
    readonly repositories: ReadonlyArray<FeatureProjectRepositoryCheckout>;
  }>;
  readonly complete: boolean;
  readonly nextThreadId?: ThreadId;
}

/** Says nothing about checkouts, so an item has no path, branch or repositories to misread. */
export interface FeatureProjectMemberPage {
  readonly items: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly archived: boolean;
  }>;
  readonly complete: boolean;
  readonly nextThreadId?: ThreadId;
}

export class FeatureProjectWorkerError extends Schema.TaggedError<
  FeatureProjectWorkerError,
  { readonly brand: unique symbol }
>()("FeatureProjectWorkerError", {
  /** `unproven-checkout` has the meaning it has on `FeatureServiceError`. */
  reason: Schema.Literals(["invalid-input", "unavailable", "unproven-checkout", "storage"]),
}) {}

export class FeatureProjectWorker extends Context.Service<
  FeatureProjectWorker,
  {
    readonly project: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly archived: boolean;
      readonly repositories: ReadonlyArray<FeatureProjectRepository>;
    };
    readonly workerId: string;
    readonly generation: string;
    /** Derived files survive restarts; a root or worker-version change selects a fresh directory. */
    readonly cache: {
      readonly directory: string;
      readonly revision: string;
      readonly retention: "derived";
    };
    /** Succeeds once this plugin's worker has begun for every project T3 had at start-up, except
     * those it will not start. A worker can wait for it in its own `run`. Fails when one could not
     * begin, or start-up failed or ended, without saying which. Absent on an older host. */
    readonly projectsStarted?: Effect.Effect<void, FeatureProjectWorkerError>;
    /**
     * Pages the project's threads. T3 starts Git for each distinct checkout on a page, so pass
     * `checkouts: false` when only membership matters. A host without that option ignores it and
     * returns the full page.
     */
    readonly worktrees: {
      (
        query: FeatureProjectMemberQuery,
      ): Effect.Effect<FeatureProjectMemberPage, FeatureProjectWorkerError>;
      (
        query: FeatureProjectWorktreeQuery,
      ): Effect.Effect<FeatureProjectWorktreePage, FeatureProjectWorkerError>;
    };
  }
>()("@t3tools/plugin-api/featureProjectWorkers/FeatureProjectWorker") {}

/** Resources come from the verified bundle; child processes belong to this worker's lifetime. */
export class FeatureProjectWorkerResources extends Context.Service<
  FeatureProjectWorkerResources,
  {
    readonly dataPath: (localId: string) => Effect.Effect<string, FeatureResourceError>;
    readonly open: (
      localId: string,
      input: typeof PluginOperationJson.Type,
    ) => Stream.Stream<typeof PluginOperationJson.Type, FeatureResourceError>;
  }
>()("@t3tools/plugin-api/featureProjectWorkers/FeatureProjectWorkerResources") {}

export interface FeatureProjectWorkerImplementation {
  readonly declaration: FeatureProjectWorkerDeclaration;
  readonly run: Effect.Effect<
    void,
    unknown,
    | Scope.Scope
    | FeatureProjectWorker
    | FeatureProjectWorkerResources
    | FeatureProjectEvidence
    | FeatureProjectStorage
    | FeatureProjectStorageWriter
    | FeatureServiceInvocation
    | FeatureServices
    | FeatureState
  >;
}

const decodeDeclaration = Schema.decodeUnknownSync(FeatureProjectWorkerDeclaration);
const equivalent = Schema.toEquivalence(FeatureProjectWorkerDeclaration);
const decodeImplementation = Schema.decodeUnknownSync(
  Schema.Struct({
    declaration: FeatureProjectWorkerDeclaration,
    run: Schema.declare((value): value is FeatureProjectWorkerImplementation["run"] =>
      Effect.isEffect(value),
    ),
  }),
);

export function validateFeatureProjectWorkers(
  values: ReadonlyArray<unknown> | undefined,
  declarations: ReadonlyArray<FeatureProjectWorkerDeclaration> | undefined,
): ReadonlyArray<FeatureProjectWorkerImplementation> | undefined {
  if (declarations === undefined && values === undefined) return undefined;
  if (declarations === undefined || values === undefined || values.length !== declarations.length)
    throw new Error("Project worker declarations differ from their implementations.");
  const remaining = new Map(declarations.map((declaration) => [declaration.localId, declaration]));
  return values.map((input) => {
    const value = decodeImplementation(input);
    const expected = remaining.get(value.declaration.localId);
    if (expected === undefined || !equivalent(value.declaration, expected))
      throw new Error("Invalid project worker implementation.");
    remaining.delete(value.declaration.localId);
    return value;
  });
}

const validResourcePath = Schema.is(FeatureResourceDeclaration.fields.path);
const stagedPath = (resource: FeatureProjectWorkerResource): string =>
  resource.gzip ? resource.path.slice(0, -3) : resource.path;
const pathsOverlap = (first: string, second: string): boolean => {
  const left = first.toLowerCase();
  const right = second.toLowerCase();
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
};

export function validateFeatureProjectWorkerDeclaration(
  input: FeatureProjectWorkerDeclaration,
): void {
  const { resources = [] } = decodeDeclaration(input);
  let bytes = 0;
  let expansions = 0;
  for (const [index, resource] of resources.entries()) {
    if (resource.protocol !== undefined && resource.kind === "data")
      throw new Error("Only workers can accept queries.");
    if (resource.gzip !== undefined) {
      if (
        resource.kind !== "data" ||
        !resource.path.endsWith(".gz") ||
        !validResourcePath(stagedPath(resource))
      )
        throw new Error("Gzip expansion requires a data resource with a valid staged path.");
      if (++expansions > 1) throw new Error("Only one gzip expansion is allowed per worker.");
    }
    bytes += resource.size;
    for (const previous of resources.slice(0, index)) {
      const overlap =
        previous.platforms.some((platform) => resource.platforms.includes(platform)) &&
        previous.architectures.some((architecture) =>
          resource.architectures.includes(architecture),
        );
      if (
        overlap &&
        (resource.localId === previous.localId ||
          pathsOverlap(previous.path, resource.path) ||
          pathsOverlap(stagedPath(previous), stagedPath(resource)))
      )
        throw new Error("Project worker resources overlap on a supported target.");
    }
  }
  if (bytes > 134_217_728) throw new Error("Project worker resources exceed the bundle budget.");
}
