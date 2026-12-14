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
    const sha256 = input.kind === "workspace" ? input.sha256 : undefined;
    const checkoutDigest = input.kind === "workspace" ? input.checkoutDigest : undefined;
    if (
      input.environmentId !== environmentId ||
      (input.kind === "workspace" && input.projectId !== projectId)
    )
      return refused("scope-mismatch");
    if (
      "revision" in input ||
      "commit" in input ||
      "ref" in input ||
      !isThreadId(threadId) ||
      (input.kind === "workspace" && !isDigest(checkoutDigest)) ||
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
      thread.id === threadId && thread.projectId === projectId && thread.deletedAt === null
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
      const file = yield* readFile.run(appAtomRegistry, {
        environmentId,
        input: { cwd, relativePath: path, ...(checkoutDigest && { includeSourceIdentity: true }) },
      });
      if (
        current() ||
        file.exists === false ||
        file.readOnly ||
        file.truncated ||
        file.relativePath !== path
      )
        return refused("unavailable");
      const text = file.contents;
      if (checkoutDigest && file.sourceIdentity?.checkoutDigest !== checkoutDigest)
        return refused("scope-mismatch");
      const changed = sha256 !== undefined && file.sourceIdentity?.sha256 !== sha256;
      if (current() || (yield* checkout) !== cwd) return refused("scope-mismatch");
      if (changed) return refused("source-changed");
      if (line !== undefined && line > text.split(/\r\n|\r|\n/, line).length)
        return refused("unavailable");
      return { text, cwd };
    });
    const exit = await Effect.runPromiseExit(load.pipe(Effect.timeout("5 seconds")), {
      signal: controller.signal,
    });
    if (navigation.current === controller) navigation.current = null;
    const stale = current();
    if (stale) return stale;
    if (exit._tag === "Failure") return refused("unavailable");
    if ("status" in exit.value) return exit.value;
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
      return location.kind === "workspace"
        ? open(location)
        : Promise.resolve(refused("unavailable"));
    },
    openActivityFile: (file: Extract<WorkspaceResource, { kind: "file" }>) => open({ ...file }),
  };
}
