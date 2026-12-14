import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import type { WorkspaceSourceLocation, WorkspaceSourceResult } from "@t3tools/plugin-api/ui";
import { useGT } from "gt-react";
import { lazy, Suspense, use, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { create } from "zustand";
import { useAtomValue } from "@effect/atom-react";
import { getUiComposition } from "~/federation/uiComposition";
import { useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

const ReadOnlySourcePreview = lazy(() => import("../files/ReadOnlySourcePreview"));

interface Source {
  target: ScopedThreadRef;
  projectId: ProjectId;
  parentId: ThreadId | undefined;
  cwd: string;
  path: string;
  line: number | undefined;
  text: string;
  review?: Pick<
    Extract<WorkspaceSourceLocation, { kind: "review" }>,
    "host" | "repository" | "number" | "side" | "commit"
  >;
  view: Window;
  isCurrent: () => boolean;
}

type Destination = Source & { settle: (visible: boolean | "superseded") => void };
const useDestination = create<{ source: Destination | null }>(() => ({ source: null }));

export function revealWorkspaceSource(source: Source, reveal: () => void | Promise<void>) {
  return new Promise<WorkspaceSourceResult>((resolve) => {
    useDestination.getState().source?.settle("superseded");
    const timeout = source.view.setTimeout(() => settle(false), 5000);
    const settle = (visible: boolean | "superseded") => {
      if (useDestination.getState().source?.settle !== settle) return;
      source.view.clearTimeout(timeout);
      if (visible === true && source.isCurrent()) resolve({ status: "completed" });
      else {
        useDestination.setState({ source: null });
        resolve({
          status: "refused",
          reason: visible === "superseded" ? "inactive" : "unavailable",
        });
      }
    };
    useDestination.setState({ source: { ...source, settle } });
    try {
      void reveal()?.catch(() => settle(false));
    } catch {
      settle(false);
    }
  });
}

export function WorkspaceSourceDialog(props: {
  threadRef: ScopedThreadRef;
  projectId: ProjectId;
  cwd: string;
  parentId: ThreadId | undefined;
}) {
  const view = useOwnerWindow();
  const hidden = use(HiddenThreadContext);
  const source = useDestination(({ source }) =>
    !hidden &&
    source?.view === view &&
    source.target.environmentId === props.threadRef.environmentId &&
    source.target.threadId === props.threadRef.threadId &&
    source.parentId === props.parentId &&
    source.projectId === props.projectId &&
    source.cwd === props.cwd
      ? source
      : null,
  );
  return source ? <SourceDialog source={source} /> : null;
}

function SourceDialog({ source }: { source: Destination }) {
  const gt = useGT();
  const registry = getUiComposition();
  const { review } = source;
  useQuietThreadShell(review ? source.target : null);
  useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  useAtomValue(environmentSession.transportSessionAtom(source.target.environmentId));
  useAtomValue(serverEnvironment.configValueAtom(source.target.environmentId));
  const readFiles = useEnvironmentScope(source.target.environmentId, AuthFilesystemReadScope);
  const readThreads = useEnvironmentScope(source.target.environmentId, AuthOrchestrationReadScope);
  const mounted = useRef<Destination | null>(null);
  const available = readFiles && readThreads && source.isCurrent();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires the host navigation when the owner leaves or loses access
  useLayoutEffect(() => {
    if (!available) return source.settle(false);
    mounted.current = source;
    return () => {
      mounted.current = null;
      queueMicrotask(() => {
        if (mounted.current !== source) source.settle(false);
      });
    };
  }, [source, available]);
  if (!available) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) source.settle(false);
      }}
    >
      <DialogPopup
        data-operator-activity="file"
        data-operator-path={source.path}
        data-operator-owner-thread-key={scopedThreadKey(source.target)}
        data-operator-owner-project-id={source.projectId}
        className="flex h-[80dvh] w-[90vw] max-w-5xl flex-col overflow-hidden"
      >
        <div className="px-4 py-3 pr-12">
          <DialogTitle>
            <span className="block truncate">
              {gt`Read-only`} ·{" "}
              {review &&
                `${review.host}/${review.repository}#${review.number} · ${review.side}@${review.commit.slice(0, 12)} · `}
              {source.path}
              {source.line ? `:${source.line}` : ""}
            </span>
          </DialogTitle>
        </div>
        <Suspense fallback={null}>
          <ReadOnlySourcePreview
            name={source.path}
            text={source.text}
            initialLine={source.line}
            viewScope={{ ...source.target, projectId: source.projectId }}
            onReveal={source.settle}
          />
        </Suspense>
      </DialogPopup>
    </Dialog>
  );
}
