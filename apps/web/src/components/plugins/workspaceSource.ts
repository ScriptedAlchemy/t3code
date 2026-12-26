import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId, type EnvironmentId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { ProjectReadFileInput } from "@t3tools/contracts/project";
import { PullRequestRevisionFileInput } from "@t3tools/contracts/pullRequest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { sha256 as hash } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type {
  OpenWorkspaceSource,
  WorkspaceResource,
  WorkspaceSourceLocation,
  WorkspaceSourceResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import { isAbsolutePath, isHostPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readProject } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, readEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { threadPopoutWindow } from "~/threadPopoutStore";
import type { AdmitProject } from "./useProjectNavigation";
import { captureSourceOrigin, revealWorkspaceSource } from "./WorkspaceSourceDialog";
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
const isReviewInput = Schema.is(PullRequestRevisionFileInput);
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const isDigest = Schema.is(Digest);
// The owning server hashes the canonical checkout root and the file bytes it read. Only that
// report proves which checkout served the bytes, so the client never derives it.
const isSourceIdentity = Schema.is(Schema.Struct({ checkoutDigest: Digest, sha256: Digest }));
const isThreadId = Schema.is(ThreadId);
const refused = (reason: Extract<WorkspaceSourceResult, { status: "refused" }>["reason"]) =>
  ({ status: "refused", reason }) as const;

const isCheckoutPath = (path: unknown): path is string =>
  typeof path === "string" &&
  !isHostPath(path) &&
  !path.includes("\0") &&
  !/[\\:]/.test(path) &&
  path.split("/").every((part) => part && part !== "." && part !== "..");

type WorkspaceLocation = Extract<WorkspaceSourceLocation, { kind: "workspace" }>;
type ReviewLocation = Extract<WorkspaceSourceLocation, { kind: "review" }>;
type ActivityFile = Extract<WorkspaceResource, { kind: "file" }>;

/** The app state and environment RPCs a source request reads. */
const appSourceIo = {
  serverConfig: (environmentId: EnvironmentId) =>
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
  session: (environmentId: EnvironmentId) =>
    Option.getOrNull(
      AsyncResult.getOrElse(
        appAtomRegistry.get(environmentSession.transportSessionAtom(environmentId)),
        () => Option.none(),
      ),
    ),
  canRead: (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthFilesystemReadScope) &&
    readEnvironmentScope(environmentId, AuthOrchestrationReadScope),
  workspaceRoot: (project: ScopedProjectRef) => readProject(project)?.workspaceRoot,
  ownerThread: (target: ScopedThreadRef) =>
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(target))?.projection.thread,
  ownerDeleted: (target: ScopedThreadRef) =>
    appAtomRegistry.get(environmentThreadDetails.statusAtom(target)) === "deleted",
  popoutWindow: threadPopoutWindow,
  readOwner: (environmentId: EnvironmentId, threadId: ThreadId) =>
    readOwner.run(appAtomRegistry, { environmentId, input: { threadId, fields: [] } }),
  readFile: (environmentId: EnvironmentId, input: ProjectReadFileInput) =>
    readFile.run(appAtomRegistry, { environmentId, input }),
  readReview: (environmentId: EnvironmentId, input: PullRequestRevisionFileInput) =>
    readReview.run(appAtomRegistry, { environmentId, input }),
  captureOrigin: captureSourceOrigin,
  reveal: revealWorkspaceSource,
};
export type WorkspaceSourceIo = typeof appSourceIo;

type WorkspaceSourceHost = Parameters<typeof createWorkspaceSourceAction>[0];

/**
 * Opens sources of the surface's own project with `own`, and of any project its navigation admits
 * in the surface's own dialog. Each request is bound to the project it was admitted for.
 */
export function openSourceAcrossProjects(
  own: OpenWorkspaceSource,
  host: Omit<WorkspaceSourceHost, "allowed" | "parent" | "surface"> & {
    readonly allowed: () => boolean;
    readonly surface: object;
    readonly admitProject: AdmitProject;
  },
): OpenWorkspaceSource {
  return async (source) => {
    const location = { ...source };
    if (location.projectId === host.projectId || location.environmentId !== host.environmentId)
      return own(location);
    const project = host.admitProject(location.projectId);
    if (project.status === "refused") return project;
    return createWorkspaceSourceAction({
      ...host,
      originProjectId: host.projectId,
      projectId: project.projectId,
      allowed: () => host.allowed() && project.isCurrent(),
    }).openSource(location);
  };
}

export function createWorkspaceSourceAction(
  host: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    /** The surface's project when the source belongs to another one. */
    originProjectId?: ProjectId;
    entry: Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
    hostIsCurrent: () => boolean;
    originIsCurrent: () => boolean;
    allowed: (target: ScopedThreadRef) => boolean;
    navigation: () => { current: AbortController | null };
    parent?: ScopedThreadRef;
    /** A surface without a right panel, such as a project page, that mounts its own dialog. */
    surface?: object;
    view: Window;
    /** Called once per request, before it awaits, so the destination keeps the invoking origin. */
    destination: (target: ScopedThreadRef) =>
      | {
          reveal: () => void | Promise<void>;
          isCurrent: () => boolean;
          onUnavailable: () => void;
        }
      | undefined;
  },
  io: WorkspaceSourceIo = appSourceIo,
) {
  const { environmentId, projectId } = host;
  const readGeneration = () =>
    workspaceRuntimeRequestGeneration(io.serverConfig(environmentId), host, host.entry);
  const readSession = () => io.session(environmentId);
  const generation = readGeneration();
  const session = readSession();
  const open = async (
    input: WorkspaceLocation | ReviewLocation | ActivityFile,
  ): Promise<WorkspaceSourceResult> => {
    const { threadId, line } = input;
    // Providers record the absolute path of a file they touched. Only the owner's checkout, known
    // once its server answers, can make it relative.
    const absolutePath =
      input.kind === "file" && typeof input.path === "string" && isAbsolutePath(input.path);
    const workspace = input.kind === "workspace" ? input : undefined;
    const review = input.kind === "review" ? input : undefined;
    const sha256 = input.kind === "file" ? undefined : input.sha256;
    if (
      input.environmentId !== environmentId ||
      (input.kind !== "file" && input.projectId !== projectId)
    )
      return refused("scope-mismatch");
    // The server reads the reviewed blob only for these exact fields; nothing else may ride along.
    const reviewFields = review && {
      projectId,
      threadId: review.threadId,
      host: review.host,
      repository: review.repository,
      number: review.number,
      side: review.side,
      commit: typeof review.commit === "string" ? review.commit.toLowerCase() : review.commit,
      path: review.path,
    };
    if (
      "revision" in input ||
      (!review && ("commit" in input || "side" in input)) ||
      (review &&
        ("checkoutDigest" in review || !isReviewInput(reviewFields) || !isDigest(sha256))) ||
      "ref" in input ||
      !isThreadId(threadId) ||
      (workspace && !isDigest(workspace.checkoutDigest)) ||
      (workspace && line !== undefined && sha256 === undefined) ||
      (!absolutePath && !isCheckoutPath(input.path)) ||
      (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) ||
      (sha256 !== undefined && !isDigest(sha256))
    )
      return refused("unavailable");
    const reviewInput = isReviewInput(reviewFields) ? reviewFields : undefined;
    const target = scopeThreadRef(environmentId, threadId);
    const projectRef = scopeProjectRef(environmentId, projectId);
    const root = io.workspaceRoot(projectRef);
    const localOwner = () => io.ownerThread(target);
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
      if (!io.canRead(environmentId)) return refused("permission-denied");
      if (!root || io.workspaceRoot(projectRef) !== root || !host.allowed(target))
        return refused("scope-mismatch");
      // A thread's own dialog cannot show in a window that no longer shows the thread.
      const popout = io.popoutWindow(target);
      if (!host.surface && popout && popout !== host.view) return refused("unavailable");
      return null;
    };
    const check = () => {
      const denied = checkAccess();
      if (denied) return denied;
      if (io.ownerDeleted(target)) return refused("unavailable");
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
    // The way back is the control and panel tab of this request, not wherever focus is later.
    const origin = io.captureOrigin({
      view: host.view,
      projectId: host.originProjectId ?? projectId,
      panel: host.surface ? null : (host.parent ?? target),
    });
    const destination = host.destination(target);
    const navigation = host.navigation();
    navigation.current?.abort();
    const controller = new AbortController();
    navigation.current = controller;
    const current = () =>
      controller.signal.aborted || !host.originIsCurrent() ? refused("inactive") : check();
    // The location's thread owns the checkout. Its server projection, not the panel's thread or a
    // cached path, names the one checkout this request may read.
    const checkout = Effect.map(io.readOwner(environmentId, threadId), ({ thread }) =>
      thread.id === threadId && thread.projectId === projectId && thread.deletedAt === null
        ? (thread.worktreePath ?? root)
        : null,
    );
    const load = Effect.gen(function* () {
      // Only waits for the server. `current` compares generations, because a plugin that starts
      // late is missing from the session's first config.
      yield* session.initialConfig;
      const beforeOwner = current();
      if (beforeOwner) return beforeOwner;
      const cwd = yield* checkout;
      checkoutPath ??= cwd ?? undefined;
      const afterOwner = current();
      if (afterOwner) return afterOwner;
      if (!cwd || cwd !== checkoutPath) return refused("scope-mismatch");
      const path = absolutePath ? workspaceRelativeFilePath(input.path, cwd) : input.path;
      if (!isCheckoutPath(path)) return refused("unavailable");
      if (reviewInput) {
        const reviewed = yield* io.readReview(environmentId, reviewInput);
        const afterReview = current();
        if (afterReview) return afterReview;
        if (
          !("text" in reviewed) ||
          reviewed.reviewed.side !== reviewInput.side ||
          reviewed.reviewed.commit.toLowerCase() !== reviewInput.commit ||
          reviewed.reviewed.path !== path
        )
          return refused("unavailable");
        if (bytesToHex(hash(new TextEncoder().encode(reviewed.text))) !== sha256)
          return refused("source-changed");
        if ((yield* checkout) !== cwd) return refused("scope-mismatch");
        const { host, repository, number, side, commit } = reviewInput;
        return {
          text: reviewed.text,
          cwd,
          path,
          review: { host, repository, number, side, commit },
        };
      }
      const request = {
        cwd,
        relativePath: path,
        ...(workspace && { includeSourceIdentity: true }),
      };
      const file = yield* io.readFile(environmentId, request);
      const afterRead = current();
      if (afterRead) return afterRead;
      if (file.exists === false || file.readOnly || file.truncated || file.relativePath !== path)
        return refused("unavailable");
      if (workspace) {
        const identity = "sourceIdentity" in file ? file.sourceIdentity : undefined;
        if (!isSourceIdentity(identity)) return refused("unavailable");
        if (
          identity.checkoutDigest !== workspace.checkoutDigest ||
          (sha256 !== undefined && identity.sha256 !== sha256)
        )
          return refused("source-changed");
      }
      if ((yield* checkout) !== cwd) return refused("scope-mismatch");
      return { text: file.contents, cwd, path };
    });
    // A reviewed revision may be fetched from the code host; a checkout read is local.
    const exit = await Effect.runPromiseExit(
      load.pipe(Effect.timeout(review ? "30 seconds" : "5 seconds")),
      { signal: controller.signal },
    );
    if (navigation.current === controller) navigation.current = null;
    const stale = current();
    if (stale) return stale;
    if (exit._tag === "Failure") return refused("unavailable");
    if ("status" in exit.value) return exit.value;
    if (line !== undefined && line > exit.value.text.split(/\r\n|\r|\n/, line).length)
      return refused("unavailable");
    const result = await io.reveal(
      {
        ...exit.value,
        target,
        projectId,
        line,
        view: host.view,
        parentId:
          host.surface || host.parent?.threadId === threadId ? undefined : host.parent?.threadId,
        origin,
        ...(host.surface && { host: host.surface }),
        isCurrent: () => (destination?.isCurrent() ?? host.originIsCurrent()) && !check(),
      },
      () => destination?.reveal(),
    );
    if (result.status === "refused" && result.reason === "unavailable") {
      const denied = checkAccess();
      if (denied) return denied;
      // The dialog may already have returned to the origin; the destination still reports it.
      destination?.onUnavailable();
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
    openActivityFile: (file: ActivityFile) => open({ ...file }),
  };
}
