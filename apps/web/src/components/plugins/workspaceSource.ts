import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type ProjectReadFileInput,
  type ScopedProjectRef,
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
import { readProject } from "~/state/entities";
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
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const isDigest = Schema.is(Digest);
// The owning server hashes the canonical checkout root and the file bytes it read. Only that
// report proves which checkout served the bytes, so the client never derives it.
const isSourceIdentity = Schema.is(Schema.Struct({ checkoutDigest: Digest, sha256: Digest }));
const isThreadId = Schema.is(ThreadId);
const refused = (reason: Extract<WorkspaceSourceResult, { status: "refused" }>["reason"]) =>
  ({ status: "refused", reason }) as const;

type WorkspaceLocation = Extract<WorkspaceSourceLocation, { kind: "workspace" }>;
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
  poppedOut: (target: ScopedThreadRef) => threadPopoutWindow(target) !== null,
  readOwner: (environmentId: EnvironmentId, threadId: ThreadId) =>
    readOwner.run(appAtomRegistry, { environmentId, input: { threadId, fields: [] } }),
  readFile: (environmentId: EnvironmentId, input: ProjectReadFileInput) =>
    readFile.run(appAtomRegistry, { environmentId, input }),
  reveal: revealWorkspaceSource,
};
export type WorkspaceSourceIo = typeof appSourceIo;

export function createWorkspaceSourceAction(
  host: {
    environmentId: EnvironmentId;
    projectId: ProjectId;
    entry: Pick<RegisteredWorkspacePanel, "pluginId" | "releaseId">;
    hostIsCurrent: () => boolean;
    originIsCurrent: () => boolean;
    allowed: (target: ScopedThreadRef) => boolean;
    navigation: () => { current: AbortController | null };
    parent?: ScopedThreadRef;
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
  const open = async (input: WorkspaceLocation | ActivityFile): Promise<WorkspaceSourceResult> => {
    const { threadId, path, line } = input;
    const workspace = input.kind === "workspace" ? input : undefined;
    const sha256 = workspace?.sha256;
    if (input.environmentId !== environmentId || (workspace && workspace.projectId !== projectId))
      return refused("scope-mismatch");
    if (
      "revision" in input ||
      "commit" in input ||
      "side" in input ||
      "ref" in input ||
      !isThreadId(threadId) ||
      (workspace && !isDigest(workspace.checkoutDigest)) ||
      (workspace && line !== undefined && sha256 === undefined) ||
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
      if (io.poppedOut(target)) return refused("unavailable");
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
      const config = yield* session.initialConfig;
      if (workspaceRuntimeRequestGeneration(config, host, host.entry) !== generation)
        return refused("inactive");
      const beforeOwner = current();
      if (beforeOwner) return beforeOwner;
      const cwd = yield* checkout;
      checkoutPath ??= cwd ?? undefined;
      const afterOwner = current();
      if (afterOwner) return afterOwner;
      if (!cwd || cwd !== checkoutPath) return refused("scope-mismatch");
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
      return { text: file.contents, cwd };
    });
    const exit = await Effect.runPromiseExit(load.pipe(Effect.timeout("5 seconds")), {
      signal: controller.signal,
    });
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
      // The dialog may already have returned to the origin; the destination still reports it.
      destination?.onUnavailable();
    }
    return result;
  };
  return {
    openSource: (source: WorkspaceSourceLocation) => {
      const location = { ...source };
      // Review sources need a revision-file read that this host does not serve.
      return location.kind === "workspace"
        ? open(location)
        : Promise.resolve(refused("unavailable"));
    },
    openActivityFile: (file: ActivityFile) => open({ ...file }),
  };
}
