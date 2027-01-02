import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { screenViewAdmits } from "@t3tools/client-runtime/pluginRuntime/screenView";
import {
  clientOf,
  handOf,
  placeOf,
  type ThreadConversation,
  type ViewClient,
  type ViewEvent,
  type ViewLocation,
  type ViewPlace,
  type ViewStage,
} from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PluginHostProvider,
  type ScreenViewHand,
  type ScreenViewStay,
  type ScreenViewThreadTools,
  type WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredScreenView } from "@t3tools/plugin-api/ui-registry";
import * as Brand from "effect/Brand";
import * as Option from "effect/Option";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition, useUiCompositionValue } from "~/federation/uiComposition";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "~/rightPanelLayout";
import { useRightPanelStore } from "~/rightPanelStore";
import type { AppRouter } from "~/router";
import { useProject } from "~/state/entities";
import { usePreparedConnection } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { pluginControls } from "./PluginControls";
import { PageUnavailable, PluginPageBoundary } from "./PluginPageSurface";
import { PluginRequestDialog } from "./PluginRequestDialog";
import { pluginPageLink } from "./pluginPageNavigation";
import { usePluginPresentation } from "./pluginPresentation";
import { hasLeft, outliveThread } from "./screenViewNavigation";
import { nextTrip, readScreenView, sendToScreenView } from "./screenViews";
import { usePluginPageRequestActions } from "./usePluginPageRequestActions";
import { useProjectNavigation } from "./useProjectNavigation";
import { useThreadSession, useThreadTools } from "./useThreadTools";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { WorkspaceSourceDialog } from "./WorkspaceSourceDialog";

const stayId = Brand.nominal<ScreenViewStay>();
const inactive = { status: "refused", reason: "inactive" } as const;
// A web view has no native list in front of it to take away.
const ready = () => undefined;

interface StagedProps {
  readonly window: Window;
  readonly router: AppRouter;
  readonly viewId: string;
  readonly location: ViewLocation;
  readonly stage: Exclude<ViewStage, { readonly is: "none" }>;
}

/** One scene. It ends, and another may start, when the session, its grants or the release change. */
export function StagedScreenView(props: StagedProps) {
  const { window: view, viewId, stage } = props;
  const entry = useUiCompositionValue((snapshot) =>
    snapshot.screenViews.find((candidate) => candidate.id === viewId),
  );
  const access = usePluginPresentation(entry, stage.place.environmentId);
  const [admitted] = useState(access);
  const revoked = access !== admitted;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends this scene in the view store once its access is replaced, which mounts the next one
  useLayoutEffect(() => {
    if (revoked) sendToScreenView(view, viewId, { type: "revoke" });
  }, [revoked, view, viewId]);
  if (revoked) return null;
  if (!entry || !access) return <PageUnavailable />;
  return <LiveView {...props} entry={entry} access={access} />;
}

function LiveView({
  window: view,
  router,
  viewId,
  location,
  stage,
  entry,
  access,
}: StagedProps & { readonly entry: RegisteredScreenView; readonly access: object }) {
  const { environmentId, projectId } = stage.place;
  const hand = handOf(location);
  const asking = clientOf(stage, location);
  const movingTo = location.on === "nothing" ? null : (location.trip?.to ?? null);
  const here = hand.at === "here" ? hand : null;
  const chat = hand.at === "none" ? null : hand.thread;
  const send = (event: ViewEvent) => sendToScreenView(view, viewId, event);
  const read = () => readScreenView(view, viewId);
  const isOnStage = () => {
    const now = read().stage;
    return now.is === "live" && now.stay === stage.stay;
  };
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const scope = { environmentId, projectId };
  const { projectNavigation, admitProject } = useProjectNavigation({
    entry,
    scope,
    originIsCurrent: isOnStage,
  });
  const uncoverChat = () => {
    if (!chat) return;
    send({ type: "openRequest", threadId: chat.threadId });
    // On a narrow window the docked view is a sheet over the chat.
    if (view.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches)
      useRightPanelStore.getState().close(scopeThreadRef(chat.environmentId, chat.threadId));
  };
  // Whatever the view opened over itself goes with the stay that opened it.
  const [visit, setVisit] = useState({ stay: stage.stay });
  if (visit.stay !== stage.stay) setVisit({ stay: stage.stay });
  const { actions, request } = usePluginPageRequestActions(entry, scope, "", visit, admitProject, {
    window: view,
    chat: chat && {
      threadRef: scopeThreadRef(chat.environmentId, chat.threadId),
      projectId: chat.projectId,
      uncover: uncoverChat,
    },
  });

  // Without a thread here the tools stay idle: the activity of an empty thread ID has no sources.
  const threadRef = scopeThreadRef(environmentId, here?.thread.threadId ?? ("" as ThreadId));
  const threadScope = { ...scope, threadId: threadRef.threadId };
  const session = useThreadSession({ entry, scope: threadScope, connection });
  const thread = useThreadTools({
    entry,
    session,
    scope: threadScope,
    threadRef,
    projectId,
    composerDraftTarget: threadRef,
    connection,
    followsThread: true,
    admitProject,
    uncoverChat,
    openOtherRequest: (resource) =>
      actions ? actions.openRuntimeRequest(resource) : Promise.resolve(inactive),
  });
  const { openSource: _openSource, ...threadActions } = thread.props.actions;
  const tools: ScreenViewThreadTools = { ...thread.props, actions: threadActions };
  Object.defineProperties(tools, thread.signals);

  const go = async (to: string): Promise<WorkspaceActionResult> => {
    const project = admitProject(to);
    if (project.status === "refused") return project;
    const trip = nextTrip();
    const arrived = () => placeOf(read().location)?.projectId === to;
    const waits = () => {
      const now = read().location;
      return now.on !== "nothing" && now.trip?.id === trip;
    };
    const leaving = send({ type: "go", to: project.projectId, trip });
    if (waits()) {
      if (leaving.on === "project")
        // Its page takes the trip's last step when the new address arrives.
        await router.navigate(
          pluginPageLink(entry, { environmentId, projectId: project.projectId }),
        );
      else {
        // Lets the view hear where it is going before it gets there.
        await Promise.resolve();
        if (project.isCurrent()) send({ type: "arrive", trip });
      }
      if (waits()) send({ type: "refuse", trip });
    }
    return arrived() ? { status: "completed" } : inactive;
  };
  const nameOf = ({ threadId, projectId }: ThreadConversation) => ({ threadId, projectId });
  const handProps: ScreenViewHand =
    hand.at === "here"
      ? {
          at: "here",
          thread: nameOf(hand.thread),
          tools,
          ...(hand.resultKey !== null && {
            result: { key: hand.resultKey, close: () => void send({ type: "closeResult" }) },
          }),
        }
      : hand.at === "elsewhere"
        ? {
            at: "elsewhere",
            thread: nameOf(hand.thread),
            back: () => go(hand.thread.projectId),
          }
        : hand.at === "returning"
          ? { at: "returning", thread: nameOf(hand.thread) }
          : hand;

  // Every client is made for one stay and one thread, and hears nothing asked for in another.
  const bind = (asked: ViewClient | null) => ({
    asked,
    isCurrent: () => asked !== null && screenViewAdmits(read(), asked),
  });
  const [bound, setBound] = useState(() => bind(asking));
  if (bound.asked?.stay !== asking?.stay || bound.asked?.threadId !== asking?.threadId)
    setBound(bind(asking));
  const surfaceScope = Object.freeze({
    ...scope,
    ...(here && { threadId: here.thread.threadId }),
  });
  const home = location.on === "conversation" ? location.stand.conversation : null;
  return (
    <WorkspaceHostContext value={thread.resources}>
      <HostFeatureClientProvider
        pluginId={entry.pluginId}
        isCurrent={bound.isCurrent}
        scope={{ environmentId, projectId, threadId: asking?.threadId ?? null }}
      >
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          // The panel around a visiting view belongs to a thread that is not at work here.
          data-operator-owner-thread-key={here ? scopedThreadKey(threadRef) : ""}
          {...(here && {
            "data-operator-activity": "focused",
            "data-operator-owner-project-id": projectId,
          })}
        >
          <PluginHostProvider
            surface={{
              scope: surfaceScope,
              projectNavigation,
              actions,
              presentation: access,
              controls: pluginControls,
            }}
          >
            <PluginPageBoundary
              onError={(error) => getUiComposition().reportRenderFailure(viewId, error)}
            >
              <Suspense>
                <entry.Component
                  environmentId={environmentId}
                  place={{
                    projectId,
                    stay: stayId(String(stage.stay)),
                    ...(actions && { actions }),
                  }}
                  hand={handProps}
                  travel={{ projects: projectNavigation ?? noProjects, movingTo, go }}
                  ready={ready}
                />
              </Suspense>
            </PluginPageBoundary>
          </PluginHostProvider>
        </div>
        <WorkspaceSourceDialog host={visit} />
        {request && <PluginRequestDialog request={request} />}
      </HostFeatureClientProvider>
      <ProjectWatch key={projectId} place={stage.place} send={send} />
      {home && home.projectId !== projectId && (
        <ProjectWatch key={home.projectId} place={home} send={send} />
      )}
      {chat && (
        <ThreadWatch
          key={chat.threadId}
          thread={chat}
          onGone={() => outliveThread(view, router, viewId, chat)}
        />
      )}
    </WorkspaceHostContext>
  );
}

const noProjects = {
  getSnapshot: () => [],
  subscribe: () => () => undefined,
};

/** Tells the view when a project it stands in, or came from, is removed or gets a new root. */
function ProjectWatch({
  place,
  send,
}: {
  readonly place: ViewPlace;
  readonly send: (event: ViewEvent) => ViewLocation;
}) {
  const { environmentId, projectId } = place;
  const project = useProject({ environmentId, projectId });
  const listed =
    project && project.archivedAt == null && !project.isScratch
      ? JSON.stringify([project.workspaceRoot, project.createdAt])
      : null;
  const known = useRef(listed);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports a change in the server's project list to the view's store
  useLayoutEffect(() => {
    const before = known.current;
    known.current = listed;
    if (before === null || before === listed) return;
    send({
      type: listed === null ? "projectGone" : "projectReplaced",
      place: { environmentId, projectId: ProjectId.make(projectId) },
    });
  });
  return null;
}

/** Tells the view when the thread in hand is deleted or archived. */
function ThreadWatch({
  thread,
  onGone,
}: {
  readonly thread: ThreadConversation;
  readonly onGone: () => void;
}) {
  const gone = useAtomValue(
    environmentThreadDetails.stateAtom(scopeThreadRef(thread.environmentId, thread.threadId)),
    hasLeft,
  );
  const reported = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports a server deletion to the view's store, after the route has left the thread
  useEffect(() => {
    if (!gone || reported.current) return;
    reported.current = true;
    onGone();
  });
  return null;
}
