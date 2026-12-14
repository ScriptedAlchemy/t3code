import { sha256 as hash } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  ORCHESTRATION_V2_WS_METHODS,
  PullRequestRevisionFileInput,
  ThreadId,
  type ThreadPullRequestLink,
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type {
  WorkspaceResource,
  WorkspaceSourceLocation,
  WorkspaceSourceResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import { isHostPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject, readThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, readEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { threadPopoutWindow } from "~/threadPopoutStore";
import { revealWorkspaceSource } from "./WorkspaceSourceDialog";
import { workspaceRuntimeRequestGeneration } from "./workspaceRuntimeRequests";

const readOwner = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-source:owner",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});
const readFile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-source:file",
  tag: WS_METHODS.projectsReadFile,
});
const readReview = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-source:review",
  tag: WS_METHODS.pullRequestsReadRevisionFile,
});
const isReview = Schema.is(PullRequestRevisionFileInput);
const isThreadId = Schema.is(ThreadId);
const isDigest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const refused = (reason: Extract<WorkspaceSourceResult, { status: "refused" }>["reason"]) =>
  ({ status: "refused", reason }) as const;

export function createWorkspaceSourceAction(host: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  entry: Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
  hostIsCurrent: () => boolean;
  originIsCurrent: () => boolean;
  allowed: (target: ScopedThreadRef) => boolean;
  navigation: () => { current: AbortController | null };
  parent?: ScopedThreadRef;
  view: Window;
  destination: (target: ScopedThreadRef) =>
    | {
        reveal: () => void | Promise<void>;
        isCurrent: () => boolean;
        onUnavailable: () => void;
      }
    | undefined;
}) {
  const { environmentId, projectId } = host;
  const readGeneration = () =>
    workspaceRuntimeRequestGeneration(
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      host,
      host.entry,
    );
  const readSession = () =>
    Option.getOrNull(
      AsyncResult.getOrElse(
        appAtomRegistry.get(environmentSession.transportSessionAtom(environmentId)),
        () => Option.none(),
      ),
    );
  const generation = readGeneration();
  const session = readSession();
  const open = async (
    input: WorkspaceSourceLocation | Extract<WorkspaceResource, { kind: "file" }>,
  ): Promise<WorkspaceSourceResult> => {
    const { threadId, path, line } = input;
    const review = input.kind === "review" ? input : undefined;
    const sha256 = input.kind === "file" ? undefined : input.sha256;
    const checkoutDigest = input.kind === "workspace" ? input.checkoutDigest : undefined;
    if (
      input.environmentId !== environmentId ||
      (input.kind !== "file" && input.projectId !== projectId)
    )
      return refused("scope-mismatch");
    if (
      "revision" in input ||
      (!review && ("commit" in input || "side" in input)) ||
      (review &&
        ("checkoutDigest" in review ||
          !isReview(review) ||
          !review.host ||
          !review.side ||
          !isDigest(sha256))) ||
      "ref" in input ||
      !isThreadId(threadId) ||
      (input.kind === "workspace" && !isDigest(checkoutDigest)) ||
      (input.kind === "workspace" && line !== undefined && sha256 === undefined) ||
      typeof path !== "string" ||
      isHostPath(path) ||
      path.includes("\0") ||
      /[\\:]/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) ||
      (sha256 !== undefined && !isDigest(sha256))
    )
      return refused("unavailable");
    const target = scopeThreadRef(environmentId, threadId);
    const projectRef = scopeProjectRef(environmentId, projectId);
    const root = readProject(projectRef)?.workspaceRoot;
    const localOwner = () =>
      appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection.thread;
    const linked = (links: ReadonlyArray<ThreadPullRequestLink> | undefined) =>
      !review ||
      visibleThreadPullRequests(links ?? []).some(
        (link) =>
          link.host === review.host &&
          link.repository === review.repository &&
          link.number === review.number,
      );
    const local = localOwner();
    let checkoutPath = local ? (local.worktreePath ?? root) : undefined;
    const checkAccess = () => {
      if (
        !host.hostIsCurrent() ||
        session === null ||
        generation === null ||
        readSession() !== session ||
        readGeneration() !== generation
      )
        return refused("inactive");
      if (
        !readEnvironmentScope(environmentId, AuthFilesystemReadScope) ||
        !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
      )
        return refused("permission-denied");
      if (!root || readProject(projectRef)?.workspaceRoot !== root || !host.allowed(target))
        return refused("scope-mismatch");
      if (review) {
        const shell = readThreadShell(target);
        if (
          shell?.projectId !== projectId ||
          !linked(shell.pullRequests) ||
          (checkoutPath !== undefined && (shell.worktreePath ?? root) !== checkoutPath)
        )
          return refused("scope-mismatch");
      }
      if (threadPopoutWindow(target)) return refused("unavailable");
      return null;
    };
    const check = () => {
      const denied = checkAccess();
      if (denied) return denied;
      if (appAtomRegistry.get(environmentThreadDetails.statusAtom(target)) === "deleted")
        return refused("unavailable");
      const local = localOwner();
      if (
        local &&
        (local.deletedAt !== null ||
          local.projectId !== projectId ||
          (checkoutPath !== undefined && (local.worktreePath ?? root) !== checkoutPath))
      )
        return refused("scope-mismatch");
      return null;
    };
    if (!host.originIsCurrent()) return refused("inactive");
    const denied = check();
    if (denied || !session) return denied ?? refused("inactive");
    const navigation = host.navigation();
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    const current = () =>
      controller.signal.aborted || !host.originIsCurrent() ? refused("inactive") : check();
    const owner = readOwner.run(appAtomRegistry, {
      environmentId,
      input: { threadId, fields: [] },
    });
    const checkout = Effect.map(owner, ({ thread }) =>
      thread.id === threadId &&
      thread.projectId === projectId &&
      thread.deletedAt === null &&
      linked(thread.pullRequests)
        ? (thread.worktreePath ?? root)
        : null,
    );
    const load = Effect.gen(function* () {
      const config = yield* session.initialConfig;
      if (workspaceRuntimeRequestGeneration(config, host, host.entry) !== generation || current())
        return refused("inactive");
      const cwd = yield* checkout;
      checkoutPath ??= cwd ?? undefined;
      if (!cwd || cwd !== checkoutPath || current()) return refused("scope-mismatch");
      if (review) {
        const { host, repository, number, side } = review;
        const commit = review.commit.toLowerCase();
        const file = yield* readReview.run(appAtomRegistry, {
          environmentId,
          input: { projectId, host, repository, number, side, commit, path },
        });
        if (
          current() ||
          !("text" in file) ||
          file.reviewed?.side !== side ||
          file.reviewed.commit !== commit ||
          file.reviewed.path !== path
        )
          return refused("unavailable");
        if (bytesToHex(hash(new TextEncoder().encode(file.text))) !== sha256)
          return refused("source-changed");
        if ((yield* checkout) !== cwd || current()) return refused("scope-mismatch");
        return { text: file.text, cwd, review: { host, repository, number, side, commit } };
      }
      const read = readFile.run(appAtomRegistry, {
        environmentId,
        input: { cwd, relativePath: path, ...(checkoutDigest && { includeSourceIdentity: true }) },
      });
      const loadFile = Effect.gen(function* () {
        const file = yield* read;
        if (
          current() ||
          file.exists === false ||
          file.readOnly ||
          file.truncated ||
          file.relativePath !== path
        )
          return refused("unavailable");
        if (checkoutDigest && file.sourceIdentity?.checkoutDigest !== checkoutDigest)
          return refused("scope-mismatch");
        if (sha256 !== undefined && file.sourceIdentity?.sha256 !== sha256)
          return refused("source-changed");
        return { text: file.contents };
      });
      const initial = yield* loadFile;
      if ("status" in initial) return initial;
      if ((yield* checkout) !== cwd || current()) return refused("scope-mismatch");
      // A dirty edit can land while the owner is loading, without moving HEAD.
      // Reveal the last verified bytes, including for a file-only retry.
      const confirmed = checkoutDigest ? yield* loadFile : initial;
      if ("status" in confirmed) return confirmed;
      const { text } = confirmed;
      return { text, cwd };
    });
    const exit = await Effect.runPromiseExit(
      load.pipe(Effect.timeout(review ? "30 seconds" : "5 seconds")),
      {
        signal: controller.signal,
      },
    );
    if (navigation.current === controller) navigation.current = null;
    const stale = current();
    if (stale) return stale;
    if (exit._tag === "Failure") return refused("unavailable");
    if ("status" in exit.value) return exit.value;
    if (line !== undefined && line > exit.value.text.split(/\r\n|\r|\n/, line).length)
      return refused("unavailable");
    const destination = host.destination(target);
    const result = await revealWorkspaceSource(
      {
        ...exit.value,
        target,
        projectId,
        path,
        line,
        view: host.view,
        parentId: host.parent?.threadId === threadId ? undefined : host.parent?.threadId,
        isCurrent: () => (destination?.isCurrent() ?? host.originIsCurrent()) && !check(),
      },
      () => destination?.reveal(),
    );
    if (result.status === "refused" && result.reason === "unavailable") {
      const denied = checkAccess();
      if (denied) return denied;
      if (destination?.isCurrent()) destination.onUnavailable();
    }
    return result;
  };
  return {
    openSource: (source: WorkspaceSourceLocation) => {
      const location = { ...source };
      return location.kind === "workspace" || location.kind === "review"
        ? open(location)
        : Promise.resolve(refused("unavailable"));
    },
    openActivityFile: (file: Extract<WorkspaceResource, { kind: "file" }>) => open({ ...file }),
  };
}
