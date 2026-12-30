import { useAtom, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { lazy, Suspense, useEffect } from "react";
import { T, useMessages } from "gt-react";
import { codeIndexLabels } from "@t3tools/client-runtime/projectCode";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { useRightPanelStore } from "~/rightPanelStore";
import { projectCode } from "~/state/projectCode";
import { codeExplorerRequestAtom } from "./openCodeExplorer";

// Ordinary chat never loads the explorer; its chunk arrives the first time one opens.
const CodeExplorer = lazy(() => import("./CodeExplorer"));
const CodeIndexBrowser = lazy(() => import("./CodeIndexBrowser"));

export function CodeExplorerDialogHost(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const m = useMessages();
  const [request, setRequest] = useAtom(codeExplorerRequestAtom);
  const canQuery = useAtomValue(projectCode.query.permissionAtom(props.environmentId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the keep-alive request atom on unmount or revoked access so a stale request cannot reopen the dialog
  useEffect(() => {
    if (!canQuery) setRequest(null);
    return () => setRequest(null);
  }, [canQuery, setRequest]);
  const active =
    canQuery &&
    request !== null &&
    request.environmentId === props.environmentId &&
    request.projectId === props.projectId
      ? request
      : null;
  const openSource = (path: string, line: number) => {
    if (!active) return;
    setRequest(null);
    useRightPanelStore.getState().openFile(active.threadRef, path, line);
  };
  return (
    <Dialog
      open={active !== null}
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
    >
      <DialogPopup className="max-w-6xl has-[[data-code-index-overview]]:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{active?.symbol ? <T>Code explorer</T> : <T>Code index</T>}</DialogTitle>
          <DialogDescription>
            {active?.symbol ? (
              <T>
                Static callers and callees around a symbol, read from this checkout's code index.
              </T>
            ) : (
              m(codeIndexLabels.hint)
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {active ? (
            <Suspense
              fallback={
                <p role="status" className="text-sm text-muted-foreground">
                  <T>Opening code explorer…</T>
                </p>
              }
            >
              {active.symbol ? (
                <CodeExplorer
                  key={active.key}
                  environmentId={active.environmentId}
                  projectId={active.projectId}
                  serverThreadId={active.serverThreadId}
                  symbol={active.symbol}
                  onOpen={openSource}
                />
              ) : (
                <CodeIndexBrowser
                  key={active.key}
                  target={{ ...active.threadRef, projectId: active.projectId }}
                  onOpen={openSource}
                  onClose={() => setRequest(null)}
                />
              )}
            </Suspense>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
