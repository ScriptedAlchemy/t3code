import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { ScreenViewMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  viewOwner,
  type ViewAsker,
} from "@t3tools/client-runtime/pluginRuntime/screenViewBridgeRules";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import {
  type ActivitySnapshot,
  PluginHostProvider,
  type PluginProjectDestination,
  type ScreenViewHand,
  type ScreenViewProps,
  type ScreenViewStay,
  type WorkspaceActionResult,
} from "@t3tools/plugin-api/ui";
import * as Brand from "effect/Brand";
import { type ComponentType, Suspense, useEffect, useState } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { bridgedInvoke, createBridgedFeatureClient } from "./bridgedFeatureClient";
import {
  actionResult,
  bridgedOpenSource,
  RuntimeWorkspaceProvider,
  useKeyed,
  useRuntimeWorkspace,
} from "./WorkspacePanelRuntime";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onView">;

const stayOf = Brand.nominal<ScreenViewStay>();

/** A bridge whose every call names who asks, so the host never runs one in a later place. */
const askingAs = (
  bridge: Pick<PluginRuntimeClient, "request">,
  asked: ViewAsker,
): Pick<PluginRuntimeClient, "request"> => ({
  request: (method, params, signal, onFeed) =>
    bridge.request(method, params, signal, onFeed, asked),
});

/** The listed projects as an external store, which keeps its snapshot until one of them changes. */
function createProjectList(initial: ReadonlyArray<PluginProjectDestination>) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    publish: (next: ReadonlyArray<PluginProjectDestination>) => {
      if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

/**
 * A plugin screen's live view in the runtime page, mounted once. The native client sends the whole
 * view each time its place, thread, trip or grants change; the plugin hears of it as new props.
 */
export function ScreenViewRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ScreenViewMount;
  readonly View: ComponentType<ScreenViewProps>;
}) {
  const { bridge, mount, View } = props;
  const [view, setView] = useState(mount.state);
  const [projects] = useState(() => createProjectList(mount.state.projects));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client owns where the view stands and sends each change
  useEffect(
    () =>
      bridge.onView((next) => {
        projects.publish(next.projects);
        setView(next);
      }),
    [bridge, projects],
  );
  const [ready] = useState(() => {
    let drawn = false;
    return () => {
      if (drawn) return;
      drawn = true;
      bridge.post({ _tag: "screenViewReady" });
    };
  });

  const { environmentId, hand, place, feature } = view;
  const owner = viewOwner(view);
  const ownerKey = JSON.stringify([owner.stay, owner.threadId]);
  const asking = useKeyed(ownerKey, () =>
    askingAs(bridge, { stay: owner.stay, threadId: owner.threadId }),
  );
  const client = useKeyed(JSON.stringify([ownerKey, feature ?? null]), () =>
    feature ? createBridgedFeatureClient(asking, feature) : unavailableFeatureClient,
  );
  const readsProjects = feature?.canRead === true && feature.canReadFiles;
  const listed = useKeyed(JSON.stringify([ownerKey, readsProjects]), () => ({
    getSnapshot: projects.getSnapshot,
    subscribe: projects.subscribe,
    ...(readsProjects && { readProject: bridgedInvoke(asking, "screenView.readProject") }),
  }));

  const scope = {
    environmentId,
    projectId: place.projectId,
    threadId: owner.threadId ?? "",
  };
  const noActivity = useKeyed(JSON.stringify(scope), (): ActivitySnapshot => ({
    scope,
    status: "empty",
    sequence: 0,
    actors: [],
    entries: [],
    truncated: false,
  }));
  const { host, notice, ...tools } = useRuntimeWorkspace({
    bridge: asking,
    scope,
    activity: hand.at === "here" ? hand.activity : noActivity,
    canReadFiles: view.canReadFiles,
    canReadScreens: view.screens === true,
    attach: hand.at === "here" ? hand.attach : null,
  });

  const go = (projectId: string): Promise<WorkspaceActionResult> =>
    asking.request("screenView.go", { projectId }).then(actionOf);
  const actions = feature?.canRead
    ? {
        openSource: bridgedOpenSource(asking),
        openRuntimeRequest: (resource: Parameters<OpenRequest>[0]) =>
          asking.request("workspace.openResource", { resource }).then(actionOf),
      }
    : undefined;
  const handProp: ScreenViewHand =
    hand.at === "here"
      ? {
          at: "here",
          thread: hand.thread,
          tools: { ...tools, scope },
          ...(hand.resultKey !== undefined && {
            result: {
              key: hand.resultKey,
              close: () => void asking.request("screenView.closeResult", {}),
            },
          }),
        }
      : hand.at === "elsewhere"
        ? { ...hand, back: () => go(hand.thread.projectId) }
        : hand;
  return (
    <RuntimeWorkspaceProvider host={host} bridge={asking}>
      <FeatureClientProvider client={client}>
        {/* No settings controls: they read the signed-in session, which this page never holds. */}
        <PluginHostProvider
          surface={{
            scope: {
              environmentId,
              projectId: place.projectId,
              ...(owner.threadId !== null && { threadId: owner.threadId }),
            },
            actions,
          }}
        >
          <div className="flex h-dvh min-w-0 flex-col bg-background">
            {notice}
            {/* The page has mounted while the view's own code loads; `ready` says when it drew. */}
            <Suspense fallback={null}>
              <View
                environmentId={environmentId}
                place={{
                  projectId: place.projectId,
                  stay: stayOf(String(place.stay)),
                  ...(actions && { actions }),
                }}
                hand={handProp}
                travel={{ projects: listed, movingTo: view.movingTo, go }}
                ready={ready}
              />
            </Suspense>
          </div>
        </PluginHostProvider>
      </FeatureClientProvider>
    </RuntimeWorkspaceProvider>
  );
}

type OpenRequest = NonNullable<ScreenViewProps["place"]["actions"]>["openRuntimeRequest"];

/** Only a source can have changed since the plugin saw it. */
const actionOf = (answer: unknown): WorkspaceActionResult => {
  const result = actionResult(answer);
  return result.status === "refused" && result.reason === "source-changed"
    ? { status: "refused", reason: "stale-observation" }
    : (result as WorkspaceActionResult);
};
