import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type {
  LinkedItemsViewData,
  PluginRuntimeMount,
  PullRequestCodeViewMount,
  ViewMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import type {
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestRead,
  PullRequestRevisionFile,
} from "@t3tools/plugin-api/ui";
import { UiViewSurface, useUiViewArrangement } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";
import { Component, useEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { observeResize } from "../lib/observeResize";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onUpdate">;

/** Reports a render failure to the host instead of leaving a blank page. */
class Boundary extends Component<{ readonly bridge: Bridge; readonly children: ReactNode }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.bridge.post({ _tag: "failed", reason: "crashed" });
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function Mounted(props: { readonly bridge: Bridge; readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the native host the plugin rendered, once
  useLayoutEffect(() => props.bridge.post({ _tag: "mounted" }), [props.bridge]);
  return props.children;
}

function Unavailable(props: { readonly bridge: Bridge }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the native host this server does not run the contribution
  useLayoutEffect(
    () => props.bridge.post({ _tag: "failed", reason: "unavailable" }),
    [props.bridge],
  );
  return null;
}

export function PluginRuntimeSurface(props: {
  readonly bridge: Bridge;
  readonly mount: PluginRuntimeMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const snapshot = props.registry.getSnapshot();
  const { mount } = props;
  switch (mount.surface) {
    case "pull-request.code-view": {
      const view = snapshot.pullRequestCodeViews.find(({ id }) => id === mount.contributionId);
      if (!view) return <Unavailable bridge={props.bridge} />;
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <FeatureClientProvider client={unavailableFeatureClient}>
              <view.Component {...pullRequestCodeViewProps(props.bridge, mount)} />
            </FeatureClientProvider>
          </Mounted>
        </Boundary>
      );
    }
    case "view":
      return (
        <Boundary bridge={props.bridge}>
          <Mounted bridge={props.bridge}>
            <ViewRuntime
              bridge={props.bridge}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
            />
          </Mounted>
        </Boundary>
      );
  }
}

/** The plugin views around a host view. The host draws the built-in view; this reports what the
 * plugins ask of its rows, and the page's height so the host can size it. */
function ViewRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: ViewMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  const [data, setData] = useState<LinkedItemsViewData>(mount.data);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sends new rows as the thread's links change
  useEffect(() => bridge.onUpdate(setData), [bridge]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sizes the page to its content
  useEffect(() => {
    const root = document.getElementById("t3-plugin-runtime");
    if (!root) return;
    const report = () => bridge.post({ _tag: "size", height: Math.ceil(root.scrollHeight) });
    report();
    return observeResize(root, report);
  }, [bridge]);
  const admitted = new Set(
    mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  return (
    <FeatureClientProvider client={client}>
      <UiViewSurface
        registry={props.registry}
        surface={mount.view}
        scope={mount.scope}
        data={data}
        locale={props.locale}
        allowView={(view) => admitted.has(`${view.pluginId}@${view.releaseId}`)}
      >
        <ArrangementReporter bridge={bridge} />
      </UiViewSurface>
    </FeatureClientProvider>
  );
}

/** Stands in for the built-in view the host draws natively. */
function ArrangementReporter(props: { readonly bridge: Bridge }) {
  const arrangement = useUiViewArrangement();
  const json = JSON.stringify(arrangement);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host applies the arrangement to its own rows
  useEffect(() => {
    props.bridge.post({ _tag: "arrangement", arrangement: JSON.parse(json) });
  }, [props.bridge, json]);
  return null;
}

function pullRequestCodeViewProps(
  bridge: Bridge,
  mount: PullRequestCodeViewMount,
): PullRequestCodeViewProps {
  const reveal = (
    path: string,
    position?: { readonly side: "left" | "right"; readonly line: number },
    options?: { readonly pathSide: "left" | "right" },
  ) =>
    bridge.request("pullRequest.revealLocation", {
      path,
      ...(position ? { position } : {}),
      ...(options ? { pathSide: options.pathSide } : {}),
    }) as Promise<PullRequestCodeRevealResult>;
  const queryProjectCode: PullRequestRead = (input, signal) =>
    bridge.request("projectCode.query", { input }, signal) as ReturnType<PullRequestRead>;
  const { featureContext } = mount;
  return {
    ...mount.props,
    readRevisionFile: (path) =>
      bridge.request("pullRequest.readRevisionFile", { path }) as Promise<PullRequestRevisionFile>,
    revealLocation: reveal,
    ...(mount.canQueryProjectCode ? { queryProjectCode } : {}),
    ...(featureContext
      ? {
          featureContext: {
            scope: featureContext.scope,
            operations: featureContext.operations.map((operation) => ({
              ...operation,
              read: (input: unknown, signal: AbortSignal) =>
                bridge.request(
                  "feature.read",
                  { operation, input },
                  signal,
                ) as ReturnType<PullRequestRead>,
            })),
          },
        }
      : {}),
    children: <ChangedFiles files={mount.props.files} reveal={reveal} />,
  };
}

/** The host's diff lives in the native client; each file opens it at that file. */
function ChangedFiles(props: {
  readonly files: PullRequestCodeViewMount["props"]["files"];
  readonly reveal: (
    path: string,
    position?: undefined,
    options?: { readonly pathSide: "left" | "right" },
  ) => Promise<unknown>;
}) {
  return (
    <ul className="flex flex-col divide-y divide-border">
      {props.files.map((file) => (
        <li key={file.path}>
          <button
            type="button"
            className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-start text-sm"
            onClick={() =>
              void props.reveal(
                file.path,
                undefined,
                file.pathSide ? { pathSide: file.pathSide } : undefined,
              )
            }
          >
            <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
            <span className="text-success">+{file.additions}</span>
            <span className="text-destructive">−{file.deletions}</span>
          </button>
        </li>
      ))}
      {props.files.length === 0 ? (
        <li className="p-3 text-sm text-muted-foreground">
          <T>No changed files are loaded.</T>
        </li>
      ) : null}
    </ul>
  );
}
