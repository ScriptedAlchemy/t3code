import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { WorkspaceSourceLocation, WorkspaceSourceResult } from "@t3tools/plugin-api/ui";
import { VirtualizedFile } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import { useGT } from "gt-react";
import { lazy, Suspense, use, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { create } from "zustand";
import { useAtomSubscribe } from "@effect/atom-react";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { subscribeProjects } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentSession, useEnvironmentScope } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { FILE_LINK_REVEAL_ATTRIBUTE } from "../files/fileSurfaceChrome";
import { TitleWithProject, useOtherProjectName } from "../chat/otherProjectName";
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
  /** Present for a reviewed revision of a linked PR rather than the owner's checkout. */
  review?: Pick<
    Extract<WorkspaceSourceLocation, { kind: "review" }>,
    "host" | "repository" | "number" | "side" | "commit"
  >;
  view: Window;
  isCurrent: () => boolean;
  /** Recorded when the request was made, before its reads; otherwise recorded on reveal. */
  origin?: SourceOrigin;
  /** Shows the source in the `WorkspaceSourceDialog` mounted with this host, such as a page. */
  host?: object;
}

/** Where the request came from: the panel the user was in, if any, and the control they used. */
export interface SourceOrigin {
  view: Window;
  panel: ScopedThreadRef | null;
  projectId: ProjectId;
  surfaceId: string | null;
  invoker: HTMLElement | null;
}
type Origin = SourceOrigin;

/**
 * `dismissed` and `unavailable` close the view and return to the origin. `superseded` hands the
 * view to a newer source, and `detached` means the owning view went away; neither returns.
 */
type Outcome = true | "dismissed" | "unavailable" | "superseded" | "detached";

type Destination = Source & {
  /** Remounts the preview, so a second source in the same file still reveals its line. */
  id: number;
  origin: Origin;
  settle: (outcome: Outcome) => void;
  isPending: () => boolean;
  /** While the dialog is on screen, the way back waits until it has left the document. */
  setShown: (shown: boolean) => void;
  /** Returns to the origin if this source was closed rather than replaced; false otherwise. */
  leave: () => boolean;
};
const useDestination = create<{ source: Destination | null }>(() => ({ source: null }));
let nextDestinationId = 0;

/**
 * Records the panel tab and the focused control at the moment of the request. Call it before any
 * read: by the time the source arrives, focus or the panel may have moved for other reasons.
 */
export function captureSourceOrigin(input: {
  view: Window;
  projectId: ProjectId;
  /** The thread whose right panel made the request; null for a surface without a panel. */
  panel: ScopedThreadRef | null;
}): SourceOrigin {
  const { view, panel } = input;
  const active = view.document.activeElement;
  return {
    view,
    panel,
    projectId: input.projectId,
    surfaceId: panel
      ? (selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panel)?.id ??
        null)
      : null,
    invoker:
      active && active !== view.document.body && "focus" in active ? (active as HTMLElement) : null,
  };
}

function captureOrigin(source: Source): Origin {
  return captureSourceOrigin({
    view: source.view,
    projectId: source.projectId,
    panel:
      source.host !== undefined
        ? null
        : source.parentId
          ? scopeThreadRef(source.target.environmentId, source.parentId)
          : source.target,
  });
}

function originIsCurrent(source: Destination) {
  const { origin } = source;
  if (origin.view.closed) return false;
  if (origin.panel === null) return true;
  if (appAtomRegistry.get(environmentThreadDetails.statusAtom(origin.panel)) === "deleted")
    return false;
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(origin.panel))
    ?.projection.thread;
  if (thread && (thread.deletedAt !== null || thread.projectId !== origin.projectId)) return false;
  if (origin.surfaceId === null) return true;
  const active = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    origin.panel,
  );
  // The panel still shows the origin, or the side chat this view revealed. Anything else is the
  // user's own choice since then.
  return (
    active?.id === origin.surfaceId ||
    (active?.kind === "thread" && active.threadId === source.target.threadId)
  );
}

/** Runs once no dialog is on screen, so focus that was inside it has already fallen to body. */
function returnToOrigin(source: Destination) {
  if (!originIsCurrent(source)) return;
  const { origin } = source;
  const doc = origin.view.document;
  const { invoker } = origin;
  if (origin.panel !== null && origin.surfaceId !== null) {
    const panels = useRightPanelStore.getState();
    const active = selectActiveRightPanelSurface(panels.byThreadKey, origin.panel);
    if (active?.id !== origin.surfaceId) {
      // Not a new user action: the user is going back, and focus goes to the control below.
      panels.revealSurface(origin.panel, origin.surfaceId);
      // Showing the side chat unmounted the panel, so its control has to mount again first.
      if (invoker && !invoker.isConnected && doc.hasFocus())
        requestWorkspaceFocus({ area: "panel" }, doc);
    }
  }
  if (
    invoker?.isConnected &&
    invoker.ownerDocument === doc &&
    doc.hasFocus() &&
    (doc.activeElement === null || doc.activeElement === doc.body)
  )
    invoker.focus({ preventScroll: true });
}

export function revealWorkspaceSource(source: Source, reveal: () => void | Promise<void>) {
  return new Promise<WorkspaceSourceResult>((resolve) => {
    const previous = useDestination.getState().source;
    // A source opened over another one replaces it; the way back stays the first one's.
    const origin =
      previous && previous.origin.view === source.view
        ? previous.origin
        : (source.origin ?? captureOrigin(source));
    previous?.settle("superseded");
    const timeout = source.view.setTimeout(() => settle("unavailable"), 5000);
    let pending = true;
    let shown = false;
    let returning = false;
    const finish = (result: WorkspaceSourceResult) => {
      if (!pending) return;
      pending = false;
      source.view.clearTimeout(timeout);
      resolve(result);
    };
    const settle = (outcome: Outcome) => {
      const current = useDestination.getState().source;
      if (current?.settle !== settle) return;
      if (outcome === true && source.isCurrent()) return finish({ status: "completed" });
      returning = outcome !== "superseded" && outcome !== "detached";
      useDestination.setState({ source: null });
      // Refused before it was shown (stale, timed out): nothing on screen to wait for.
      if (!shown) destination.leave();
      finish({
        status: "refused",
        reason: outcome === "superseded" || outcome === "dismissed" ? "inactive" : "unavailable",
      });
    };
    const destination: Destination = {
      ...source,
      id: ++nextDestinationId,
      origin,
      settle,
      isPending: () => pending,
      setShown: (value) => {
        shown = value;
      },
      leave: () => {
        if (!returning) return false;
        returning = false;
        returnToOrigin(destination);
        return true;
      },
    };
    useDestination.setState({ source: destination });
    try {
      void reveal()?.catch(() => settle("unavailable"));
    } catch {
      settle("unavailable");
    }
  });
}

/** Ends a source that has not appeared yet, for a later choice in the same window. */
export function supersedePendingSource(view: Window) {
  const { source } = useDestination.getState();
  if (source?.view === view && source.isPending()) source.settle("superseded");
}

export function WorkspaceSourceDialog(
  props:
    | {
        threadRef: ScopedThreadRef;
        projectId: ProjectId;
        cwd: string;
        parentId: ThreadId | undefined;
      }
    | { host: object },
) {
  const view = useOwnerWindow();
  const hidden = use(HiddenThreadContext);
  const source = useDestination(({ source }) => {
    if (hidden || source?.view !== view) return null;
    if ("host" in props) return source.host === props.host ? source : null;
    return source.host === undefined &&
      source.target.environmentId === props.threadRef.environmentId &&
      source.target.threadId === props.threadRef.threadId &&
      source.parentId === props.parentId &&
      source.projectId === props.projectId &&
      source.cwd === props.cwd
      ? source
      : null;
  });
  return source ? <SourceDialog source={source} /> : null;
}

function SourceDialog({ source }: { source: Destination }) {
  const gt = useGT();
  // The destination object stays the same across a reconnect or a plugin replacement.
  const revalidate = () => {
    if (!source.isCurrent()) source.settle("unavailable");
  };
  useAtomSubscribe(
    environmentSession.transportSessionAtom(source.target.environmentId),
    revalidate,
  );
  useAtomSubscribe(serverEnvironment.configValueAtom(source.target.environmentId), revalidate);
  // Another project's source stays open over its page, so its project can go away on its own.
  const isCurrent = useSyncExternalStore(subscribeProjects, source.isCurrent);
  const readFiles = useEnvironmentScope(source.target.environmentId, AuthFilesystemReadScope);
  const readThreads = useEnvironmentScope(source.target.environmentId, AuthOrchestrationReadScope);
  const project = useOtherProjectName(
    source.target.environmentId,
    source.projectId,
    source.origin.projectId,
  );
  const mounted = useRef<Destination | null>(null);
  const revealed = useRef<Destination | null>(null);
  const available = readFiles && readThreads && isCurrent;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retires the host navigation when the owner leaves or loses access
  useLayoutEffect(() => {
    if (available) {
      mounted.current = source;
      source.setShown(true);
    } else source.settle("unavailable");
    return () => {
      mounted.current = null;
      source.setShown(false);
      queueMicrotask(() => {
        if (!source.leave() && mounted.current !== source) source.settle("detached");
      });
    };
  }, [source, available]);
  if (!available) return null;
  const { line, review } = source;
  const title = [
    gt`Read-only`,
    review && `${review.host}/${review.repository}#${review.number}`,
    review && `${review.side}@${review.commit.slice(0, 12)}`,
    line ? `${source.path}:${line}` : source.path,
  ]
    .filter(Boolean)
    .join(" · ");
  const revealLine: FileOptions<unknown, undefined>["onPostRender"] = (node, instance, phase) => {
    if (phase === "unmount") return;
    if (line === undefined) {
      if (node.isConnected) source.settle(true);
      return;
    }
    const row = () => node.shadowRoot?.querySelector(`[data-line="${line}"]`);
    // Rows remount as the viewer scrolls; keep the revealed line marked.
    if (revealed.current === source) return row()?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
    revealed.current = source;
    const mark = () => {
      const target = row();
      if (!target?.isConnected) return source.settle("unavailable");
      target.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
      source.settle(true);
    };
    node.ownerDocument.defaultView?.requestAnimationFrame(() => {
      if (!node.isConnected || revealed.current !== source) return;
      if (!(instance instanceof VirtualizedFile)) {
        row()?.scrollIntoView({ block: "center" });
        return mark();
      }
      instance.scrollToLine(line, "center", (result) => {
        if (revealed.current !== source) return;
        if (result !== "settled") return source.settle("unavailable");
        mark();
      });
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) source.settle("dismissed");
      }}
    >
      <DialogPopup
        data-operator-activity="file"
        data-operator-path={source.path}
        data-operator-owner-thread-key={scopedThreadKey(source.target)}
        data-operator-owner-project-id={source.projectId}
        className="flex h-[80dvh] w-[90vw] max-w-5xl flex-col overflow-hidden"
        // Another window's composer keeps its focus; the way back is restored by returnToOrigin.
        initialFocus={source.view.document.hasFocus()}
        finalFocus={false}
      >
        <div className="px-4 py-3 pr-12">
          <DialogTitle>
            <TitleWithProject stacked title={title} project={project} />
          </DialogTitle>
        </div>
        <Suspense fallback={null}>
          <ReadOnlySourcePreview
            key={source.id}
            name={source.path}
            text={source.text}
            onPostRender={revealLine}
          />
        </Suspense>
      </DialogPopup>
    </Dialog>
  );
}
