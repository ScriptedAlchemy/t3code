import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type {
  PluginRuntimeMount,
  PullRequestCodeViewMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import type {
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestRead,
  PullRequestRevisionFile,
} from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { T } from "gt-react";
import { Component, useLayoutEffect, type ReactNode } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";

type Bridge = Pick<PluginRuntimeClient, "post" | "request">;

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
}) {
  const snapshot = props.registry.getSnapshot();
  const surface: PluginRuntimeMount["surface"] = props.mount.surface;
  switch (surface) {
    case "pull-request.code-view": {
      const mount = props.mount;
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
  }
}

export function pullRequestCodeViewProps(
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
