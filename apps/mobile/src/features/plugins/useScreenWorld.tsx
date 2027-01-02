import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  isPluginScreenRoot,
  type PluginScreen,
  pluginScreenForTarget,
  type PluginScreenRoute,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import {
  PLUGIN_RUNTIME_READY_DEADLINE_MS,
  type PluginRuntimeFailure,
} from "@t3tools/client-runtime/pluginRuntime/host";
import { bindProjectAccess } from "@t3tools/client-runtime/pluginRuntime/projectNavigation";
import type { ScreenViewMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  advanceScreenView,
  CLOSED_SCREEN_VIEW,
  readScreenView,
} from "@t3tools/client-runtime/pluginRuntime/screenView";
import {
  screenViewPageKey,
  standingOf,
  viewOwner,
} from "@t3tools/client-runtime/pluginRuntime/screenViewBridgeRules";
import {
  offeredFace,
  OPENING_FACES,
  shownFace,
  turnFace,
  type ViewFaceEvent,
} from "@t3tools/client-runtime/pluginRuntime/screenViewFaceRules";
import {
  admittedScreenView,
  bridgedProjectReads,
  screenViewMount,
  screenViewState,
} from "@t3tools/client-runtime/pluginRuntime/screenViewHost";
import {
  reaccessScreenView,
  relistScreenView,
  routeScreenView,
  type ScreenViewRoute,
  travelScreenView,
} from "@t3tools/client-runtime/pluginRuntime/screenViewRoute";
import {
  conditionPasses,
  sameAccess,
  viewCondition,
} from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import { viewConditionText } from "@t3tools/client-runtime/pluginRuntime/screenViewStatus";
import {
  createViewAccessAtom,
  threadHasLeft,
  underAccess,
} from "@t3tools/client-runtime/pluginRuntime/screenViewWatch";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { useAppForeground } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { PluginRuntimeView, usePluginRuntimeFailureText } from "./PluginRuntimeView";
import { invokeFeature, readFeatureBridgeContext } from "./useFeatureBridge";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";
import { useWorkspaceSurface } from "./useWorkspaceSurface";
import { useWorkspacePanelMedia } from "./workspacePanels";

const viewAccessAtom = createViewAccessAtom({
  ...environmentSession,
  configValueAtom: serverEnvironment.configValueAtom,
});
const NO_THREAD = Atom.make(EMPTY_ENVIRONMENT_THREAD_STATE);

/** A plugin screen that opens on its live view, in the project its route names. */
export type WorldRoute = PluginScreenRoute & { readonly projectId: ProjectId };

export const opensWorld = (screen: PluginScreen, route: PluginScreenRoute): route is WorldRoute =>
  screen.view === true && isPluginScreenRoot(route) && route.projectId !== undefined;

interface RoutedScreen {
  readonly screen: PluginScreen;
  readonly config: ServerConfig;
}

/**
 * The screen a route opened, or what to say where there is none. One with a live view stays while
 * its environment is away or its plugin starts, so it comes back where the user left it.
 */
export function useRoutedScreen(route: PluginScreenRoute): {
  readonly shown: RoutedScreen | null;
  readonly condition: ReturnType<typeof viewCondition>;
  readonly text: string | null;
} {
  const { environmentId, pluginId, screenId } = route;
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const found = pluginScreenForTarget(config, route);
  const [kept, setKept] = useState<(RoutedScreen & { readonly route: PluginScreenRoute }) | null>(
    null,
  );
  if (found && config && (kept?.config !== config || kept.route !== route))
    setKept({ screen: found, config, route });
  const own =
    kept?.route.environmentId === environmentId &&
    kept.screen.source.pluginId === pluginId &&
    kept.screen.localId === screenId
      ? kept
      : null;
  const releaseId = route.releaseId ?? own?.screen.source.releaseId ?? "";
  const access = useAtomValue(viewAccessAtom(environmentId, { pluginId, releaseId }));
  const condition = viewCondition(access, false);
  if (found && config) return { shown: { screen: found, config }, condition, text: null };
  const waits = own !== null && conditionPasses(condition) && opensWorld(own.screen, route);
  return {
    shown: waits ? own : null,
    condition,
    text:
      own === null || condition === "live" || condition === "stopped"
        ? null
        : viewConditionText(
            condition,
            { name: own.screen.title, host: own.config.environment.label, access },
            m,
          ),
  };
}

/** The world beside a plugin screen's list. The list is always the screen's own. */
export interface ScreenWorld {
  readonly shown: "world" | "list";
  /** What the switch in the bar turns to, or null when this environment serves no world. */
  readonly offered: "world" | "list" | null;
  readonly loading: boolean;
  /** Why the world is not there, for a notice over the list. */
  readonly problem: string | null;
  /** The user can try again. Otherwise the world comes back by itself. */
  readonly canRetry: boolean;
  /** The user scrolled, tapped or chose the list, so it stays where they have it. */
  readonly listInUse: boolean;
  readonly turn: (event: ViewFaceEvent) => void;
  /** The world, filling its parent. Lay the list over it while `shown` is the list. */
  readonly layer: ReactNode;
}

/**
 * Keeps the one live view of a plugin screen and its web view. A new route, a trip, other work and
 * a reconnect reach the mounted page as updates; only `screenViewPageKey` mounts another.
 */
export function useScreenWorld(input: {
  readonly route: WorldRoute;
  readonly screen: PluginScreen;
  readonly config: ServerConfig;
}): ScreenWorld {
  const { route, screen, config } = input;
  const { environmentId } = route;
  const { pluginId, releaseId } = screen.source;
  const [view, setView] = useState(() => routeScreenView(CLOSED_SCREEN_VIEW, route));
  const [openedRoute, setOpenedRoute] = useState<ScreenViewRoute>(route);
  if (openedRoute !== route) {
    setOpenedRoute(route);
    setView((current) => routeScreenView(current, route));
  }
  const [faces, setFaces] = useState(OPENING_FACES);
  const turn = (event: ViewFaceEvent) => setFaces((current) => turnFace(current, event));
  const [failure, setFailure] = useState<PluginRuntimeFailure>("load-failed");
  const fail = (reason: PluginRuntimeFailure) => {
    setFailure(reason);
    turn("failed");
  };

  const selection = usePluginRuntimeSelection(environmentId);
  const entry = admittedScreenView(config, environmentId, selection.contributions, screen);
  const standing = standingOf(view);
  const projectId = standing?.place.projectId ?? route.projectId;
  const threadId = standing === null ? null : viewOwner(standing).threadId;
  const surface = useWorkspaceSurface({
    environmentId,
    projectId,
    threadId: threadId ?? "",
    release: entry && { pluginId, releaseId },
  });
  const { activity, attach, bridge, canRead, canReadFiles } = surface;

  const [access] = useState(() =>
    bindProjectAccess({
      environmentId,
      entry: { pluginId, releaseId },
      readProjects: () => appAtomRegistry.get(environmentProjects.projectsAtom),
      isCurrent: () => true,
      projectReads: bridgedProjectReads({
        context: () =>
          readFeatureBridgeContext({ environmentId, projectId: null, threadId: null }, [
            { pluginId, releaseId },
          ]),
        invoke: invokeFeature,
      }),
      subscribeChanges: (listener) =>
        appAtomRegistry.subscribe(environmentProjects.projectsAtom, listener),
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the app's project list while the screen is open
  useEffect(() => access.mount(), [access]);
  const projects = useSyncExternalStore(access.projects.subscribe, access.projects.getSnapshot);
  const [listed, setListed] = useState(projects);
  if (listed !== projects) {
    setListed(projects);
    setView((current) => relistScreenView(current, environmentId, listed, projects));
  }
  const [accessAtom] = useState(() => viewAccessAtom(environmentId, { pluginId, releaseId }));
  const viewAccess = useAtomValue(accessAtom);
  const [reached, setReached] = useState(viewAccess);
  if (reached !== viewAccess) {
    setReached(viewAccess);
    setView((current) => reaccessScreenView(current, reached, viewAccess));
  }
  const condition = viewCondition(viewAccess, false);
  const live = condition === "live";
  const [wasLive, setWasLive] = useState(live);
  if (wasLive !== live) {
    setWasLive(live);
    if (live) turn("reconnected");
  }
  // Also while the view visits another project, where its thread is the way home.
  const { hand } = readScreenView(view);
  const chat = hand.at === "none" ? null : hand.thread;
  const chatHasLeft = useAtomValue(
    chat === null ? NO_THREAD : environmentThreadDetails.stateAtom(chat),
    threadHasLeft,
  );
  if (chat !== null && chatHasLeft)
    setView((current) =>
      advanceScreenView(current, { type: "conversationGone", conversation: chat }),
    );

  const state =
    entry &&
    screenViewState({
      view,
      projects,
      activity: activity.snapshot,
      attach,
      canReadFiles,
      screens: canRead,
      feature: bridge.context,
    });
  // Ids this app's bridge cannot carry come from an environment of another version.
  if (entry && standing && state === null && faces.page !== "failed") fail("incompatible");
  const pageKey =
    entry && standing && state
      ? screenViewPageKey({ contributionId: entry.id, releaseId, attempt: faces.attempt }, standing)
      : null;
  const [mounted, setMounted] = useState<{
    readonly key: string | null;
    readonly mount: ScreenViewMount | null;
  }>({ key: null, mount: null });
  if (mounted.key !== pageKey)
    setMounted({
      key: pageKey,
      mount:
        entry && state
          ? screenViewMount({ contributionId: entry.id, release: { pluginId, releaseId }, state })
          : null,
    });
  const mount = mounted.key === pageKey ? mounted.mount : null;
  // A frame or a half-sent image belongs to the thread and place it was taken in.
  const media = useWorkspacePanelMedia(
    pageKey && standing ? JSON.stringify([pageKey, standing.place.stay, threadId]) : null,
  );

  const focused = useIsFocused();
  const foreground = useAppForeground();
  const waiting = faces.page === "loading" && focused && foreground;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bounds how long a page on screen may take to draw; one behind another screen draws nothing and is not late
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setFailure("load-failed");
      setFaces((current) => turnFace(current, "failed"));
    }, PLUGIN_RUNTIME_READY_DEADLINE_MS);
    return () => clearTimeout(timer);
  }, [waiting]);

  const m = useMessages();
  const failureText = usePluginRuntimeFailureText();
  const served = entry !== null || selection.status === "loading";
  const shown = live ? shownFace(faces) : "list";
  const waitText =
    live || condition === "loading" || condition === "stopped"
      ? null
      : viewConditionText(
          condition,
          { name: screen.title, host: config.environment.label, access: viewAccess },
          m,
        );
  return {
    shown: mount === null ? "list" : shown,
    offered: live && served && standing !== null ? offeredFace(faces) : null,
    loading:
      condition === "loading" || (live && served && standing !== null && faces.page === "loading"),
    problem:
      waitText ??
      (live && entry && faces.page === "failed" ? failureText(screen.title, failure) : null),
    canRetry: live,
    listInUse: faces.face === "list",
    turn,
    layer:
      mount && state && faces.page !== "failed" ? (
        <View
          className="absolute inset-0"
          // Only a laid out, unhidden web view draws, and `ready` waits for it to have drawn.
          pointerEvents={shown === "world" ? "auto" : "none"}
          accessibilityElementsHidden={shown !== "world"}
          importantForAccessibility={shown === "world" ? "auto" : "no-hide-descendants"}
        >
          <PluginRuntimeView
            key={pageKey}
            environmentId={environmentId}
            mount={mount}
            label={screen.title}
            edgeToEdge
            screenView={state}
            activity={activity.snapshot}
            onLoading={() => turn("loading")}
            onScreenViewReady={() => turn("drawn")}
            onFailed={fail}
            handlers={underAccess(
              {
                ...bridge.handlers,
                ...capabilityHandlers(
                  { ...mount, state },
                  {
                    workspace: {
                      ...surface.services(media),
                      access: () => ({
                        sourceThreadIds: activity.sourceThreadIds,
                        canReadFiles,
                        attach,
                        projectOf: (id) =>
                          readThreadShell({ environmentId, threadId: ThreadId.make(id) })
                            ?.projectId ?? null,
                      }),
                    },
                    screenView: {
                      access,
                      go: (project) => {
                        if (!project.isCurrent()) return { status: "refused", reason: "inactive" };
                        setView((current) => travelScreenView(current, project.projectId));
                        return { status: "completed" };
                      },
                      closeResult: () =>
                        setView((current) => advanceScreenView(current, { type: "closeResult" })),
                    },
                  },
                ),
              },
              () => sameAccess(viewAccess, appAtomRegistry.get(accessAtom)),
            )}
          />
        </View>
      ) : null,
  };
}
