import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  readScreenView as readView,
  screenViewAdmits,
} from "@t3tools/client-runtime/pluginRuntime/screenView";
import {
  screenViewHand,
  screenViewPlace,
} from "@t3tools/client-runtime/pluginRuntime/screenViewProps";
import {
  accessEvent,
  clientOf,
  handOf,
  placeOf,
  type ThreadConversation,
  type ViewAccess,
  type ViewClient,
  viewCondition,
  type ViewCondition,
  type ViewEvent,
  type ViewLocation,
  type ViewStage,
} from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import { viewConditionText } from "@t3tools/client-runtime/pluginRuntime/screenViewStatus";
import {
  threadHasLeft,
  watchProjectList,
} from "@t3tools/client-runtime/pluginRuntime/screenViewWatch";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PluginHostProvider,
  type PluginProjectDestination,
  type ScreenViewThreadTools,
  type WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredScreenView } from "@t3tools/plugin-api/ui-registry";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition, useUiCompositionValue } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "~/rightPanelLayout";
import { useRightPanelStore } from "~/rightPanelStore";
import type { AppRouter } from "~/router";
import { readProjects, subscribeProjects } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { usePreparedConnection } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import { Button } from "../ui/button";
import { pluginControls } from "./PluginControls";
import { PageUnavailable, PluginPageBoundary } from "./PluginPageSurface";
import { PluginRequestDialog } from "./PluginRequestDialog";
import { pluginPageLink } from "./pluginPageNavigation";
import { useViewAccess } from "./pluginPresentation";
import { PluginStatus, PluginStopped } from "./PluginStatus";
import { outliveThread, screenTitleIn } from "./screenViewNavigation";
import { nextTrip, readScreenView, sendToScreenView } from "./screenViews";
import { usePluginPageRequestActions } from "./usePluginPageRequestActions";
import { useProjectNavigation } from "./useProjectNavigation";
import { useThreadSession, useThreadTools } from "./useThreadTools";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { WorkspaceSourceDialog } from "./WorkspaceSourceDialog";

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

/** One scene. It ends, and another may start, when its access is over, its release goes or it stops. */
export function StagedScreenView(props: StagedProps) {
  const { window: view, router, viewId, location, stage } = props;
  const entry = useUiCompositionValue((snapshot) =>
    snapshot.screenViews.find((candidate) => candidate.id === viewId),
  );
  const [begunWith] = useState(entry?.instanceId);
  const replaced = entry?.instanceId !== begunWith;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends this scene in the view store once its registration is replaced, which mounts the next one
  useLayoutEffect(() => {
    if (replaced) sendToScreenView(view, viewId, { type: "revoke" });
  }, [replaced, view, viewId]);
  if (replaced) return null;
  const { environmentId } = stage.place;
  const send = (event: ViewEvent) => sendToScreenView(view, viewId, event);
  const hand = handOf(location);
  const chat = hand.at === "none" ? null : hand.thread;
  return (
    <>
      {entry ? <AdmittedView {...props} entry={entry} /> : <PageUnavailable />}
      <ProjectListWatch environmentId={environmentId} send={send} />
      {chat && (
        <ThreadWatch
          key={chat.threadId}
          thread={chat}
          onGone={() => outliveThread(view, router, viewId, chat)}
        />
      )}
    </>
  );
}

/** The plugin's view while it may run, and otherwise why it does not. */
function AdmittedView(props: StagedProps & { readonly entry: RegisteredScreenView }) {
  const { window: view, viewId, stage, entry } = props;
  const access = useViewAccess(entry, stage.place.environmentId);
  const { stopped } = stage;
  const [heard, setHeard] = useState<{ access: ViewAccess; change: ViewEvent | null }>({
    access,
    change: null,
  });
  if (heard.access !== access) setHeard({ access, change: accessEvent(heard.access, access) });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the view store that this scene's access changed, which ends it or starts another stay
  useLayoutEffect(() => {
    if (heard.change) sendToScreenView(view, viewId, heard.change);
  }, [heard, view, viewId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- withdraws the reported failure from the registry once this stopped scene ends
  useLayoutEffect(() => {
    if (stopped) return () => getUiComposition().retryRender(viewId);
  }, [stopped, viewId]);
  const condition = viewCondition(access, stopped);
  const [begun, setBegun] = useState(false);
  if (condition === "live" && !begun) setBegun(true);
  // The next scene takes over before this paints.
  if (heard.change?.type === "revoke") return null;
  return (
    <>
      {begun && !stopped ? (
        // Around the host's own part of the view too, so nothing that runs for it can end T3.
        <PluginPageBoundary
          onError={(error) => {
            getUiComposition().reportRenderFailure(viewId, error);
            sendToScreenView(view, viewId, { type: "fail", scene: stage.scene });
          }}
        >
          <LiveView {...props} shown={condition === "live"} />
        </PluginPageBoundary>
      ) : null}
      {condition === "live" ? null : (
        <ViewStatus
          condition={condition}
          access={access}
          entry={entry}
          environmentId={stage.place.environmentId}
          onRetry={() => sendToScreenView(view, viewId, { type: "retry" })}
        />
      )}
    </>
  );
}

function ViewStatus({
  condition,
  access,
  entry,
  environmentId,
  onRetry,
}: {
  readonly condition: Exclude<ViewCondition, "live">;
  readonly access: ViewAccess;
  readonly entry: RegisteredScreenView;
  readonly environmentId: EnvironmentId;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const title = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    screenTitleIn(config, entry),
  );
  const host = useEnvironment(environmentId)?.label ?? gt`this environment`;
  const name = title ?? gt`Plugin`;
  if (condition === "stopped") return <PluginStopped name={name} onRetry={onRetry} />;
  return (
    <PluginStatus
      action={
        condition === "off" ? (
          <Button
            size="sm"
            variant="outline"
            render={
              <Link
                to="/settings/plugins/$"
                params={{ _splat: entry.pluginId }}
                search={{ machine: environmentId, project: undefined, checkout: undefined }}
              />
            }
          >
            <T>Open Plugins</T>
          </Button>
        ) : condition === "updated" ? (
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            <T>Reload</T>
          </Button>
        ) : undefined
      }
    >
      {viewConditionText(condition, { name, host, access }, m)}
    </PluginStatus>
  );
}

function LiveView({
  window: view,
  router,
  viewId,
  location,
  stage,
  entry,
  shown,
}: StagedProps & { readonly entry: RegisteredScreenView; readonly shown: boolean }) {
  // The plugin keys what it has drawn by this, and a scene outlives a reconnect.
  const [presentation] = useState(() => Object.freeze({}));
  const { environmentId, projectId } = stage.place;
  const { hand, movingTo } = readView({ location, stage });
  const asking = clientOf(stage, location);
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
  // Every client and call is made for one stay and one thread, and hears or does nothing in another.
  const bind = (asked: ViewClient | null) => ({
    asked,
    isCurrent: () => asked !== null && screenViewAdmits(read(), asked),
  });
  const [bound, setBound] = useState(() => bind(asking));
  if (bound.asked?.stay !== asking?.stay || bound.asked?.threadId !== asking?.threadId)
    setBound(bind(asking));
  // Whatever the view opened over itself goes with them too, but waits with a view out of sight.
  const threadId = here?.thread.threadId ?? null;
  const [visit, setVisit] = useState({ stay: stage.stay, threadId });
  if (visit.stay !== stage.stay || visit.threadId !== threadId)
    setVisit({ stay: stage.stay, threadId });
  const { actions: pageActions, request } = usePluginPageRequestActions(
    entry,
    scope,
    "",
    visit,
    admitProject,
    {
      window: view,
      chat: chat && {
        threadRef: scopeThreadRef(chat.environmentId, chat.threadId),
        projectId: chat.projectId,
        uncover: uncoverChat,
      },
    },
  );
  const whileHere =
    <Input, Result>(call: (input: Input) => Promise<Result>) =>
    async (input: Input) =>
      bound.isCurrent() ? call(input) : inactive;
  const actions = pageActions && {
    openRuntimeRequest: whileHere(pageActions.openRuntimeRequest),
    ...(pageActions.openSource && { openSource: whileHere(pageActions.openSource) }),
  };

  // Without a thread here the tools stay idle: the activity of an empty thread ID has no sources.
  const threadRef = scopeThreadRef(environmentId, threadId ?? ("" as ThreadId));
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
    if (!bound.isCurrent()) return inactive;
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
  const handProps = screenViewHand(hand, {
    tools,
    closeResult: () => {
      if (bound.isCurrent()) send({ type: "closeResult" });
    },
    go,
  });

  const surfaceScope = Object.freeze({
    ...scope,
    ...(here && { threadId: here.thread.threadId }),
  });
  return (
    <WorkspaceHostContext value={thread.resources}>
      <HostFeatureClientProvider
        pluginId={entry.pluginId}
        isCurrent={bound.isCurrent}
        scope={{ environmentId, projectId, threadId: asking?.threadId ?? null }}
      >
        <div
          // Not displayed while the server is away, so the view keeps its place and stops drawing.
          className={shown ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}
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
              presentation,
              controls: pluginControls,
            }}
          >
            <Suspense>
              <entry.Component
                environmentId={environmentId}
                place={screenViewPlace({ projectId, stay: stage.stay }, actions)}
                hand={handProps}
                travel={{ projects: projectNavigation ?? noProjects, movingTo, go }}
                ready={ready}
              />
            </Suspense>
          </PluginHostProvider>
        </div>
        <WorkspaceSourceDialog host={visit} />
        {request && <PluginRequestDialog request={request} />}
      </HostFeatureClientProvider>
    </WorkspaceHostContext>
  );
}

// One list for every read: React renders again for each new snapshot, without end.
const noDestinations: ReadonlyArray<PluginProjectDestination> = [];
const noProjects = {
  getSnapshot: () => noDestinations,
  subscribe: () => () => undefined,
};

/** Tells the view what each change of its environment's project list means to it. */
function ProjectListWatch({
  environmentId,
  send,
}: {
  readonly environmentId: EnvironmentId;
  readonly send: (event: ViewEvent) => ViewLocation;
}) {
  const report = useStableCallback(send);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports changes in the server's project list to the view's store
  useLayoutEffect(
    () =>
      watchProjectList({
        environmentId,
        readProjects,
        subscribe: subscribeProjects,
        send: report,
      }),
    [environmentId, report],
  );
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
    threadHasLeft,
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
