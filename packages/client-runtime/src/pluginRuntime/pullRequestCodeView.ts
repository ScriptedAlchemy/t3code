import { sha1 } from "@noble/hashes/legacy";
import { bytesToHex } from "@noble/hashes/utils";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectCodeQuery } from "@t3tools/contracts/projectCode";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type { FeatureReadScope } from "@t3tools/plugin-api/feature-client";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import { awaitAtomResult } from "../state/runtime.ts";
import { threadPullRequestKeysEqual, visibleThreadPullRequests } from "../threadPullRequests.ts";

import { featureContributionGeneration } from "./admission.ts";
import { type LinkingThread, offersCodeViewRead, resolveLinkedThread } from "./codeViewRules.ts";
import { featureBridgeAvailability, type FeatureBridgeContext } from "./featureBridge.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import { ownedBy } from "./searchRules.ts";
import {
  PULL_REQUEST_DESCRIPTION_MAX_LENGTH,
  PULL_REQUEST_TITLE_MAX_LENGTH,
  type PluginRuntimeOperation,
  type PullRequestCodeViewData,
  type PullRequestCodeViewMount,
} from "./protocol.ts";

const MAX_REVISION_BYTES = 1024 * 1024;
const decodeQuery = Schema.decodeUnknownOption(ProjectCodeQuery, { onExcessProperty: "error" });
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export type PullRequestRevisionFile =
  | { readonly status: "ok"; readonly revision: string | null; readonly text: string }
  | { readonly status: "unavailable" | "inactive" | "invalid-path" | "failed" | "too-large" };

export type PullRequestReadResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: string; readonly message?: string };

/** Whether `bytes` are the Git blob `oid` names, so a whole-file read can be trusted line for line. */
function matchesGitBlob(bytes: Uint8Array, oid: string | undefined): boolean {
  if (!oid || !/^[0-9a-f]{7,40}$/.test(oid)) return false;
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const blob = new Uint8Array(header.length + bytes.length);
  blob.set(header);
  blob.set(bytes, header.length);
  return bytesToHex(sha1(blob)).startsWith(oid);
}

/** A changed file's head contents as a code view receives them. */
export function pullRequestRevisionFile(input: {
  readonly text: string;
  readonly newObjectId: string | undefined;
  readonly commitOid: string | null;
  readonly headOid: string | null;
}): PullRequestRevisionFile {
  if (input.text.length > MAX_REVISION_BYTES) return { status: "too-large" };
  const bytes = new TextEncoder().encode(input.text);
  if (bytes.length > MAX_REVISION_BYTES) return { status: "too-large" };
  const revision =
    input.commitOid ?? (matchesGitBlob(bytes, input.newObjectId) ? input.headOid : null);
  return { status: "ok", revision, text: input.text };
}

/** The project a review belongs to, and the thread it is linked to when it has one. */
export interface PullRequestCodeViewScope {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string | null;
}

export interface PullRequestCodeViewHost {
  readonly commitOid: string | null;
  readonly headOid: string | null;
  /** The head contents of a loaded, non-deleted changed file, or null when none has that path. */
  readonly readChangedFile: (
    path: string,
    signal: AbortSignal,
  ) => Promise<{ readonly text: string; readonly newObjectId: string | undefined } | null>;
  /** `stale` when the view is no longer the one shown, so the page cannot open a file over it. */
  /**
   * Whether the code view is still the screen shown. A page still answering while Back removes it,
   * or while a diff covers it, must not open a diff: Back would seem to go forward, and diffs would
   * stack under the one shown.
   */
  readonly isShown: () => boolean;
  readonly reveal: (
    path: string,
    position: { readonly side: "left" | "right"; readonly line: number } | undefined,
    pathSide: "left" | "right" | undefined,
  ) => Promise<"accepted" | "unavailable" | "invalid-line">;
  readonly projectCode: {
    readonly freshness: boolean;
    readonly affected: boolean;
    readonly query: (
      query: ProjectCodeQuery,
      signal: AbortSignal,
    ) => Promise<PullRequestReadResult>;
  };
  readonly readFeature: (
    operation: PluginRuntimeOperation,
    input: unknown,
    signal: AbortSignal,
  ) => Promise<PullRequestReadResult>;
}

/**
 * How long a code view's plugin read may take. A read answers from what the plugin has saved, and
 * the server ends any operation at 30 seconds; work that calls a model runs as a domain task.
 */
export const PULL_REQUEST_CODE_VIEW_READ_DEADLINE_MS = 20_000;

/**
 * The release a phone's code view reads as: the one that contributed it, and only while this
 * environment runs exactly that release. Empty until the client has read the contributions.
 */
export function pullRequestCodeViewRelease(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined,
  environmentId: string,
  contributions: ReadonlyArray<{
    readonly id: string;
    readonly surface: string;
    readonly pluginId: string;
    readonly releaseId: string;
  }>,
  contributionId: string,
): ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }> {
  const view = contributions.find(
    (entry) => entry.surface === "pull-request.code-view" && entry.id === contributionId,
  );
  return view !== undefined && featureContributionGeneration(config, environmentId, view) !== null
    ? [{ pluginId: view.pluginId, releaseId: view.releaseId }]
    : [];
}

/** One read a code view is offered, and the scope the host runs it in. */
export interface PullRequestCodeViewRead {
  readonly operation: PluginRuntimeOperation;
  readonly scope: FeatureReadScope;
}

/**
 * The plugin reads a review offers its code view, on every client. Each is checked by the client's
 * own availability rule in the scope it will run in: a project read names its project and no
 * thread, since the host refuses it a thread's scope.
 */
export function pullRequestCodeViewReads(input: {
  readonly featurePlugins: ServerConfig["featurePlugins"] | undefined;
  /** The review's project, and the thread it is linked to when it has one. */
  readonly scope: PullRequestCodeViewScope;
  /** Whether a plugin is the one that contributed the view. */
  readonly own: (pluginId: string) => boolean;
  readonly available: (
    identity: FeaturePluginIdentity,
    operation: Pick<PluginRuntimeOperation, "localId" | "version" | "scope" | "access">,
    scope: FeatureReadScope,
  ) => boolean;
}): ReadonlyArray<PullRequestCodeViewRead> {
  const { environmentId, projectId, threadId } = input.scope;
  return (input.featurePlugins ?? []).flatMap((plugin) => {
    const identity = {
      pluginId: plugin.pluginId,
      releaseId: plugin.releaseId,
      hostApiVersion: plugin.hostApiVersion,
    };
    return plugin.operations.flatMap(({ localId, version, scope, access }) => {
      // A review names a project or a thread, which no environment operation accepts.
      if (scope === "environment") return [];
      if (
        !offersCodeViewRead({
          linked: threadId !== null,
          own: input.own(plugin.pluginId),
          scope,
          access,
        })
      )
        return [];
      const target =
        scope === "project"
          ? { type: "project" as const, environmentId, projectId }
          : threadId === null
            ? null
            : { environmentId, projectId, threadId };
      const operation = { localId, version, scope, access };
      return target !== null && input.available(identity, operation, target)
        ? [{ operation: { ...identity, ...operation }, scope: target }]
        : [];
    });
  });
}

/**
 * What a phone's code view may read, from the feature bridge context of its review: the reads of the
 * release the context admits, which is the view's own, in the review's project and in its thread
 * when it is linked to one. Null when the client has no context for the project.
 */
export function pullRequestCodeViewFeatureContext(
  context: FeatureBridgeContext | undefined,
  /** `<pluginId>/<localId>` of the view. */
  contributionId: string,
): PullRequestCodeViewData["featureContext"] {
  const projectId = context?.owner.projectId;
  if (context === undefined || projectId == null) return null;
  const { environmentId, threadId } = context.owner;
  const scope = { environmentId, projectId, threadId };
  const own = (pluginId: string) => ownedBy(contributionId, pluginId);
  return {
    scope,
    operations: pullRequestCodeViewReads({
      featurePlugins: context.config.featurePlugins,
      scope,
      own,
      // A phone's view calls only as its own plugin, with or without a thread.
      available: (identity, operation, target) =>
        own(identity.pluginId) &&
        featureBridgeAvailability(context, identity, operation, target).available,
    }).map(({ operation }) => operation),
  };
}

/**
 * A code view's plugin read on a phone, run as the feature bridge's own `feature.invoke`: the same
 * owner, grant and release checks every other runtime page's reads pass, made again for each call.
 */
export function readCodeViewFeature(
  invoke: PluginRuntimeHandlers["feature.invoke"],
  review: PullRequestCodeViewScope,
): PullRequestCodeViewHost["readFeature"] {
  return async (operation, input, signal) => {
    const environmentId = EnvironmentId.make(review.environmentId);
    const projectId = ProjectId.make(review.projectId);
    // A thread read runs in the thread the review is linked to; a review linked to none has no
    // scope for one.
    const scope =
      operation.scope === "project"
        ? { type: "project" as const, environmentId, projectId }
        : review.threadId === null
          ? null
          : { environmentId, projectId, threadId: ThreadId.make(review.threadId) };
    if (invoke === undefined || scope === null) return { ok: false, code: "forbidden" };
    const { pluginId, releaseId, hostApiVersion, localId, version, access } = operation;
    return (await invoke(
      {
        identity: { pluginId, releaseId, hostApiVersion },
        operation: { localId, version, scope: operation.scope, access },
        input,
        scope,
        deadlineMs: PULL_REQUEST_CODE_VIEW_READ_DEADLINE_MS,
      },
      signal,
    )) as PullRequestReadResult;
  };
}

/**
 * The thread a review is linked to, on every client: one of its environment and project that the
 * client knows still links the pull request, by `resolveLinkedThread`. Null when none does, and
 * then the review has a project to read in and no thread to write in.
 */
export function pullRequestLinkedThread(input: {
  readonly environmentId: string;
  readonly pullRequest: {
    readonly projectId: string;
    readonly host?: string | undefined;
    readonly repository: string;
    readonly number: number;
  };
  /** The thread the reader came from, if any. */
  readonly opener: { readonly environmentId: string; readonly threadId: string } | null;
  /** The thread this review resolved to before, which it keeps while that thread still links it. */
  readonly prior?: string | null | undefined;
  /** The threads the client knows now. */
  readonly threads: Iterable<{
    readonly environmentId: string;
    readonly id: string;
    readonly projectId: string | null;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
    readonly updatedAt?: string | undefined;
  }>;
}): string | null {
  const { environmentId, pullRequest, opener } = input;
  const { host } = pullRequest;
  if (host === undefined) return null;
  const target = { host, repository: pullRequest.repository, number: pullRequest.number };
  const linking: LinkingThread[] = [];
  for (const thread of input.threads) {
    // Checked here as well as in the rule, so another project's links are never even read.
    if (thread.environmentId !== environmentId || thread.projectId !== pullRequest.projectId)
      continue;
    const link = visibleThreadPullRequests(thread.pullRequests ?? []).find((entry) =>
      threadPullRequestKeysEqual(entry, target),
    );
    if (link === undefined) continue;
    const activeAt = thread.updatedAt === undefined ? Number.NaN : Date.parse(thread.updatedAt);
    linking.push({
      id: thread.id,
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      opened: link.source === "created",
      activeAt: Number.isNaN(activeAt) ? 0 : activeAt,
    });
  }
  return resolveLinkedThread({
    environmentId,
    projectId: pullRequest.projectId,
    opener: opener !== null && opener.environmentId === environmentId ? opener.threadId : null,
    prior: input.prior ?? null,
    threads: linking,
  });
}

/** The bridge handlers of a mounted pull request code view, shared by every mobile client. */
export function pullRequestCodeViewHandlers(host: PullRequestCodeViewHost): PluginRuntimeHandlers {
  return {
    "pullRequest.readRevisionFile": async ({ path }, signal) => {
      try {
        const file = await host.readChangedFile(path, signal);
        if (signal.aborted) return { status: "inactive" };
        if (file === null) return { status: "unavailable" };
        return pullRequestRevisionFile({
          ...file,
          commitOid: host.commitOid,
          headOid: host.headOid,
        });
      } catch {
        return { status: signal.aborted ? "inactive" : "failed" };
      }
    },
    "pullRequest.revealLocation": async ({ path, position, pathSide }, signal) => {
      if (signal.aborted || !host.isShown()) return { status: "stale" };
      try {
        return { status: await host.reveal(path, position, pathSide) };
      } catch {
        return { status: "error" };
      }
    },
    "projectCode.query": async ({ input }, signal) => {
      const parsed = decodeQuery(input);
      if (parsed._tag === "None") return { ok: false, code: "invalid-input" };
      const query = parsed.value;
      if (query.operation === "freshness" && !host.projectCode.freshness)
        return { ok: false, code: "incompatible" };
      if (query.operation === "affected" && !host.projectCode.affected)
        return { ok: false, code: "incompatible" };
      return host.projectCode.query(query, signal);
    },
    "feature.read": ({ operation, input }, signal) => host.readFeature(operation, input, signal),
  };
}

/**
 * Runs a code view's project query through the client's own query atom. A layout repeats a query to
 * learn whether the workspace changed, so a held answer is no answer.
 */
export async function readProjectCodeForCodeView<A, E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>;
  readonly signal: AbortSignal;
  /** Read again after the answer, so a permission revoked meanwhile still refuses it. */
  readonly permitted: () => boolean;
  readonly describe: (error: Error) => string | null | undefined;
}): Promise<PullRequestReadResult> {
  const { signal } = input;
  if (signal.aborted) return { ok: false, code: "cancelled" };
  if (!input.permitted()) return { ok: false, code: "forbidden" };
  const result = await Effect.runPromiseExit(
    // The server ends plugin queries at 18 seconds. The rest is for a slow connection to deliver
    // the answer, or the reason there is none.
    awaitAtomResult(input.registry, input.atom, { refresh: true }).pipe(
      Effect.timeout("30 seconds"),
    ),
    { signal },
  );
  if (signal.aborted) return { ok: false, code: "cancelled" };
  if (!input.permitted()) return { ok: false, code: "forbidden" };
  if (Exit.isSuccess(result)) return { ok: true, value: result.value };
  const error = Option.getOrUndefined(Cause.findErrorOption(result.cause));
  if (Cause.isTimeoutError(error)) return { ok: false, code: "deadline" };
  if (isAuthorizationError(error)) return { ok: false, code: "forbidden" };
  if (error instanceof Error && "pluginFailure" in error)
    return {
      ok: false,
      code: error.pluginFailure === "timed-out" ? "deadline" : "unavailable",
      message: input.describe(error) ?? error.message,
    };
  return { ok: false, code: "unavailable" };
}

/** The parts of a parsed diff hunk that locate its changed lines. */
export interface ChangedRangeHunk {
  readonly deletionStart: number;
  readonly additionStart: number;
  readonly hunkContent: ReadonlyArray<
    | { readonly type: "context"; readonly lines: number }
    | { readonly type: "change"; readonly additions: number; readonly deletions: number }
  >;
}

/** The changed line ranges of one file, on each side, as a code view receives them. */
export function fileChangedRanges(hunks: ReadonlyArray<ChangedRangeHunk>) {
  const ranges: Array<{ side: "left" | "right"; startLine: number; endLine: number }> = [];
  for (const hunk of hunks) {
    let left = hunk.deletionStart;
    let right = hunk.additionStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        left += content.lines;
        right += content.lines;
        continue;
      }
      if (content.deletions > 0)
        ranges.push({ side: "left", startLine: left, endLine: left + content.deletions - 1 });
      if (content.additions > 0)
        ranges.push({ side: "right", startLine: right, endLine: right + content.additions - 1 });
      left += content.deletions;
      right += content.additions;
    }
  }
  return ranges;
}

export interface CodeViewChangedFile {
  readonly path: string;
  readonly previousPath: string | null;
  readonly changeType: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  readonly additions: number;
  readonly deletions: number;
  /** The head blob the patch names, so a whole-file read can be matched to it. */
  readonly newObjectId?: string | undefined;
  readonly hunks?: ReadonlyArray<ChangedRangeHunk> | undefined;
}

/** What a client mounts for a code view over the review it has loaded. */
export function pullRequestCodeViewMount(input: {
  readonly contributionId: string;
  readonly environmentId: string;
  readonly url: string | undefined;
  readonly title?: string | undefined;
  /** The pull request's body as the forge returned it. */
  readonly description?: string | undefined;
  readonly headOid: string | null;
  readonly commitOid: string | null;
  readonly files: ReadonlyArray<CodeViewChangedFile>;
  readonly hasMoreFiles: boolean;
  readonly reviewThreads: ReadonlyArray<{ readonly path: string; readonly isResolved: boolean }>;
  readonly reviewThreadsTruncated: boolean;
  readonly canQueryProjectCode: boolean;
  /** What the view may read of its own plugin in the review. Absent on a client without it. */
  readonly featureContext?: PullRequestCodeViewData["featureContext"];
  /** The feature bridge context of the review, for the view's own feature client. */
  readonly feature?: FeatureBridgeContext | undefined;
}): PullRequestCodeViewMount {
  const unresolved = new Map<string, number>();
  for (const thread of input.reviewThreads)
    if (!thread.isResolved) unresolved.set(thread.path, (unresolved.get(thread.path) ?? 0) + 1);
  return {
    surface: "pull-request.code-view",
    contributionId: input.contributionId,
    props: {
      environmentId: input.environmentId,
      url: input.url ?? "",
      // One that does not fit the bridge is left out, as an older host leaves out every one.
      ...(input.title !== undefined && input.title.length <= PULL_REQUEST_TITLE_MAX_LENGTH
        ? { title: input.title }
        : {}),
      ...(input.description !== undefined &&
      input.description.length <= PULL_REQUEST_DESCRIPTION_MAX_LENGTH
        ? { description: input.description }
        : {}),
      headOid: input.headOid,
      commitOid: input.commitOid,
      files: input.files.map((file) => ({
        path: file.path,
        pathSide: file.changeType === "deleted" ? ("left" as const) : ("right" as const),
        ...(file.hunks ? { changedRanges: fileChangedRanges(file.hunks) } : {}),
        additions: file.additions,
        deletions: file.deletions,
        unresolvedThreads: unresolved.get(file.path) ?? 0,
      })),
      hasMoreFiles: input.hasMoreFiles,
      reviewThreadsTruncated: input.reviewThreadsTruncated,
    },
    featureContext: input.featureContext ?? null,
    canQueryProjectCode: input.canQueryProjectCode,
    ...(input.feature ? { feature: input.feature } : {}),
  };
}

/** Where a reveal opens the client's own diff, or why it cannot. */
export function pullRequestRevealTarget(
  files: ReadonlyArray<Pick<CodeViewChangedFile, "path">>,
  path: string,
  position: { readonly side: "left" | "right"; readonly line: number } | undefined,
):
  | { readonly status: "unavailable" | "invalid-line" }
  | {
      readonly status: "accepted";
      readonly path: string;
      readonly focus?: {
        readonly side: "old" | "new";
        readonly start: number;
        readonly end: number;
      };
    } {
  if (!files.some((file) => file.path === path)) return { status: "unavailable" };
  if (position === undefined) return { status: "accepted", path };
  if (!Number.isInteger(position.line) || position.line < 1) return { status: "invalid-line" };
  const side = position.side === "left" ? "old" : "new";
  return { status: "accepted", path, focus: { side, start: position.line, end: position.line } };
}

/** The request for a changed file's contents, as the forge diff RPC takes it. */
export function pullRequestFileContentsInput<Ref extends object>(
  reference: Ref,
  commit: string | null,
  file: CodeViewChangedFile,
) {
  return {
    ...reference,
    ...(commit ? { commit } : {}),
    changeType: file.changeType,
    oldPath: file.previousPath ?? file.path,
    newPath: file.path,
  };
}
