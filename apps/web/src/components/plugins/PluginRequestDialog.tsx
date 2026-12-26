import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { lazy, Suspense, useLayoutEffect, useSyncExternalStore } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { subscribeProjects, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { TitleWithProject, useOtherProjectName } from "../chat/otherProjectName";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

export const loadRequestThread = () => import("./PluginRequestThread");
const PluginRequestThread = lazy(loadRequestThread);

export interface PluginRequestView {
  readonly target: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly pageProjectId: ProjectId;
  /** The control that opened the request, which gets focus back. */
  readonly invoker: HTMLElement | null;
  readonly isCurrent: () => boolean;
  /** The thread is on screen, or the dialog went away before it was. */
  readonly onShown: () => void;
  readonly close: () => void;
}

function subscribeCurrency(environmentId: EnvironmentId, listener: () => void) {
  const stops = [
    appAtomRegistry.subscribe(environmentSession.transportSessionAtom(environmentId), listener),
    appAtomRegistry.subscribe(serverEnvironment.configValueAtom(environmentId), listener),
    subscribeProjects(listener),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

/** Shows another project's thread over a plugin page, which stays mounted underneath. */
export function PluginRequestDialog({ request }: { readonly request: PluginRequestView }) {
  const gt = useGT();
  const { target, close } = request;
  const { environmentId } = target;
  const isCurrent = useSyncExternalStore(
    (listener) => subscribeCurrency(environmentId, listener),
    request.isCurrent,
  );
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const shell = useQuietThreadShell(target);
  const project = useOtherProjectName(environmentId, request.projectId, request.pageProjectId);
  const available = canRead && isCurrent;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires the host dialog when its page, project or access goes away
  useLayoutEffect(() => {
    if (!available) close();
  }, [available, close]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the action waiting for a thread that never showed
  useLayoutEffect(() => request.onShown, [request]);
  if (!available) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup
        className="flex h-[80dvh] w-[90vw] max-w-5xl flex-col overflow-hidden"
        // The request itself takes focus once its thread has loaded.
        initialFocus={false}
        finalFocus={() => (request.invoker?.isConnected ? request.invoker : true)}
      >
        <div className="px-4 py-3 pr-12">
          <DialogTitle>
            <TitleWithProject stacked title={shell?.title ?? gt`Loading…`} project={project} />
          </DialogTitle>
        </div>
        <Suspense fallback={null}>
          <PluginRequestThread target={target} onShown={request.onShown} />
        </Suspense>
      </DialogPopup>
    </Dialog>
  );
}
