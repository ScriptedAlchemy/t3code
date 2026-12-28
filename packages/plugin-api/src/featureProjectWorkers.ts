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

export { FeatureCheckoutGitQuery, FeatureCheckoutGitReply } from "./featureCheckoutGit.ts";

export const FeatureProjectWorkerResource = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  kind: Schema.Literals(["data", "node-worker", "native-worker"]),
  /**
   * Keep stdin open after the launch envelope for correlated, sequential operation requests.
   * On cancellation, `query-v2` and `query-v3` receive `{ id, cancel: true }`. Stop the matching request,
   * reply once with its ID and a null value, and ignore cancellation after replying.
   * `query-v2` and `query-v3` can read T3's file index. `query-v3` also requires checkout
   * byte reads. Older hosts reject the protocol during release validation.
   */
  protocol: Schema.optionalKey(Schema.Literals(["query-v1", "query-v2", "query-v3"])),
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

/**
 * A query-v2 or query-v3 worker declaring checkoutExclusions can send { id, read: { checkoutExclusions: { paths } } }.
 * Each candidate is relative to the authorized checkout, using "/" separators. Like checkoutFiles,
 * one batch must finish before another starts. Never reuse the answer in a later invocation.
 */
export const FeatureCheckoutExclusionsQuery = Schema.Struct({
  paths: Schema.NonEmptyArray(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)),
  ).check(Schema.isMaxLength(128)),
});
export type FeatureCheckoutExclusionsQuery = typeof FeatureCheckoutExclusionsQuery.Type;

/** Decisions follow request order. Only "included" permits checking membership, which still needs proof. */
export const FeatureCheckoutExclusionsPage = Schema.Union([
  Schema.Struct({ state: Schema.Literal("unavailable") }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    decisions: Schema.Array(Schema.Literals(["included", "excluded", "unknown"])).check(
      Schema.isMaxLength(128),
    ),
  }),
]);
export type FeatureCheckoutExclusionsPage = typeof FeatureCheckoutExclusionsPage.Type;

/**
 * Before it replies, a `query-v2` or `query-v3` worker can write `{ id, read: { checkoutFiles } }` to read T3's file
 * index of that request's checkout. It gets one line `{ id, read: page }`, one read at a time.
 * Neither field starts a snapshot, `cursor` continues one, and `since` asks what changed.
 */
export const FeatureCheckoutFilesQuery = Schema.Struct({
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  since: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});
export type FeatureCheckoutFilesQuery = typeof FeatureCheckoutFilesQuery.Type;

/**
 * Names to look at, never proof that others do not exist. The index leaves out what ignore files
 * name (also `.ignore`, which Git does not read), tracked files that match them, symbolic links and
 * nested checkouts. It trails the disk, so a name can be gone or ignored. Check each one with Git.
 */
export const FeatureCheckoutFilesPage = Schema.Union([
  Schema.Struct({
    /** `starting`: ask again later. `rescan`: changes were lost, so take a new snapshot. */
    state: Schema.Literals(["unavailable", "starting", "rescan"]),
  }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    kind: Schema.Literals(["snapshot", "changes"]),
    /** Relative to the checkout, with `/`. `changes` also names files that were removed. */
    files: Schema.Array(Schema.String),
    /** Pass as `since` once every page is read. Absent when nothing watches the checkout. */
    revision: Schema.optionalKey(Schema.String),
    /** More snapshot pages follow. For `changes`, `more` says to ask again from `revision`. */
    cursor: Schema.optionalKey(Schema.String),
    more: Schema.Boolean,
    /** Why files are missing beyond the filters above. */
    gaps: Schema.Array(Schema.Literals(["unwatched", "scanning", "overflow"])),
    observedAt: Schema.String,
  }),
]);
export type FeatureCheckoutFilesPage = typeof FeatureCheckoutFilesPage.Type;

export const FEATURE_CHECKOUT_BYTES_MAX = 1024 * 1024;
export const FEATURE_CHECKOUT_BYTES_MIN_FRAME = 8192;
const checkoutSize = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: FEATURE_CHECKOUT_BYTES_MAX }),
);

/**
 * A query-v3 worker writes `{ id, read: { checkoutBytes: query } }`. Paths are relative to
 * the invocation's checkout. Versions are opaque and may be persisted alongside the bytes
 * and digest from a completed batch. Use validateOnly to check them without fetching bytes.
 */
export const FeatureCheckoutBytesQuery = Schema.Struct({
  files: Schema.NonEmptyArray(
    Schema.Struct({
      path: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
      version: Schema.optionalKey(FeatureResourceDeclaration.fields.sha256),
    }),
  ).check(Schema.isMaxLength(32)),
  maxBytes: checkoutSize,
  validateOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type FeatureCheckoutBytesQuery = typeof FeatureCheckoutBytesQuery.Type;

export const FeatureCheckoutBytesResult = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("read"),
    size: checkoutSize,
    version: FeatureResourceDeclaration.fields.sha256,
    sha256: FeatureResourceDeclaration.fields.sha256,
  }),
  Schema.Struct({
    state: Schema.Literal("unchanged"),
    size: checkoutSize,
    version: FeatureResourceDeclaration.fields.sha256,
  }),
  Schema.Struct({
    state: Schema.Literal("oversized"),
    size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    reason: Schema.Literals(["file", "budget"]),
  }),
  Schema.Struct({ state: Schema.Literals(["missing", "denied", "changed", "unavailable"]) }),
]);
export type FeatureCheckoutBytesResult = typeof FeatureCheckoutBytesResult.Type;

/**
 * Each line is wrapped in `{ id, read: { checkoutBytes: frame } }`. Decode each data line
 * individually, concatenate the bytes and split by the sizes of the 'read' results in order.
 * Accept them only when the terminal frame is 'ready' and accounts for all bytes. Results match
 * the paths by position. One read (bytes or index) may be in flight at a time.
 */
export const FeatureCheckoutBytesFrame = Schema.Union([
  Schema.Struct({ data: Schema.String }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    results: Schema.Array(FeatureCheckoutBytesResult).check(Schema.isMaxLength(32)),
  }),
  Schema.Struct({ state: Schema.Literal("denied") }),
]);
export type FeatureCheckoutBytesFrame = typeof FeatureCheckoutBytesFrame.Type;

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
    if (
      resource.protocol === "query-v3" &&
      resource.maxInputBytes < FEATURE_CHECKOUT_BYTES_MIN_FRAME
    )
      throw new Error("Checkout byte reads require a larger input frame.");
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
