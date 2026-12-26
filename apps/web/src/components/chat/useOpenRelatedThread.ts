import { useOwnerWindow } from "../../lib/ownerWindow";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type SideThreadOpenIntent, sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useRef } from "react";
import { msg, useMessages } from "gt-react";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { environmentShell } from "../../state/shell";
import { readLinkedThreadOpen } from "../../state/linkedThreadView";
import { threadTitlesRead } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";

const RELATED_THREAD_SHELL_WAIT_MS = 1_000;

export function useOpenRelatedThread(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly panelRef?: ScopedThreadRef | null;
  readonly parentThreadId?: ThreadId | null;
  /** Whether this thread's work came from that one, over a link that never promised one back. */
  readonly cameFrom?: (environmentId: EnvironmentId, threadId: ThreadId) => boolean;
}) {
  const { environmentId, routeThreadKey, currentRouteThreadKeyRef, panelRef, parentThreadId } =
    input;
  const m = useMessages();
  const view = useOwnerWindow();
  const navigate = useNavigate();
  const router = useRouter();
  const openRelatedThreadGenerationRef = useRef(0);
  const readThreadTitles = useAtomCommand(threadTitlesRead, { reportFailure: false });
  // `intent` comes from the rows that open a subagent, and says the thread is one. Without it the
  // link leads to any thread, such as where a message came from, which may be out of reach or gone.
  const onOpenRelatedThread = async (
    threadId: ThreadId,
    targetEnvironmentId = environmentId,
    intent?: SideThreadOpenIntent,
  ) => {
    const generation = ++openRelatedThreadGenerationRef.current;
    const threadRef = scopeThreadRef(targetEnvironmentId, threadId);
    const location = router.latestLocation;
    const superseded = () =>
      generation !== openRelatedThreadGenerationRef.current ||
      currentRouteThreadKeyRef.current !== routeThreadKey ||
      router.latestLocation !== location;
    if (intent === undefined) {
      const open = await readLinkedThreadOpen(environmentId, targetEnvironmentId);
      if (superseded()) return;
      if (
        open === "linked" ||
        (open === "unavailable" && input.cameFrom?.(targetEnvironmentId, threadId) !== true)
      ) {
        void navigate({
          to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
          params: linkedThreadRouteParams({ viaEnvironmentId: environmentId, ...threadRef }),
        });
        return;
      }
    }
    const isEnvironmentLive = () =>
      appAtomRegistry.get(environmentShell.stateValueAtom(targetEnvironmentId)).status === "live";
    // The shell can leave idle subagent children out, so absence is not deletion there: the
    // route decides from the thread's own detail.
    const shellOmitsChildren =
      appAtomRegistry.get(serverEnvironment.configValueAtom(targetEnvironmentId))
        ?.shellThreadFamilies === true;
    // A just-launched child can reach this timeline before its shell syncs.
    if (!shellOmitsChildren && isEnvironmentLive() && readThreadShell(threadRef) === null) {
      await waitForThreadShell(threadRef, RELATED_THREAD_SHELL_WAIT_MS);
      if (superseded()) return;
    }
    const shell = readThreadShell(threadRef);
    let missing =
      shell === null ? !shellOmitsChildren && isEnvironmentLive() : shell.deletedAt != null;
    // Shells leave archived threads out too, so any thread they lack is asked for.
    if (shell === null && intent === undefined && isEnvironmentLive()) {
      const titles = await readThreadTitles({
        environmentId: targetEnvironmentId,
        input: { threadIds: [threadId] },
      });
      if (superseded()) return;
      // Deleted and unknown threads are absent from the titles; a failed read says nothing.
      missing = titles._tag === "Success" && titles.value[threadId] === undefined;
    }
    if (missing) {
      toastManager.add({ type: "info", title: m(msg("This thread is no longer available")) });
      return;
    }
    // A parent opens on the main screen; side chats and subagents honor the requested surface.
    if ((intent !== undefined || sideThreadKindOf(shell) !== null) && parentThreadId !== threadId) {
      openSideThread({
        threadRef,
        panelRef: panelRef ?? null,
        intent: intent ?? "primary",
        navigate: (ref) =>
          void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
      });
      return;
    }
    const routeRef = resolveThreadOpenRoute(threadRef, shell, view !== window);
    if (scopedThreadKey(routeRef) === routeThreadKey) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(routeRef),
    });
  };
  return onOpenRelatedThread;
}
