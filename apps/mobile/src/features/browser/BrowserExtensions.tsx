import { useAtomValue } from "@effect/atom-react";
import {
  browserAdmitted,
  browserMount,
  createBrowserHostLive,
  mobileBrowserBinding,
  mobileBrowserLifetimeKey,
  mobileBrowserTab,
  mobileBrowserViewData,
  type MobileBrowserState,
  type MobileBrowserStream,
} from "@t3tools/client-runtime/pluginRuntime/browser";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Option from "effect/Option";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions";

/** The releases whose browser toolbar, menu and panels this environment admits, and its deny rules. */
export function useBrowserExtensionReleases(environmentId: EnvironmentId) {
  const selection = usePluginRuntimeSelection(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  return {
    admitted: browserAdmitted(config, environmentId, selection.contributions),
    navigation: selection.navigation,
  };
}

let lastGeneration = 0;
// The React Compiler cannot lower an update of a module variable inside a component.
const nextGeneration = () => ++lastGeneration;

/**
 * apps/web's browser extensions for the thread's server browser tab, in the sessionless plugin
 * runtime: the admitted releases' toolbar, menu and panels. Every action they take comes back here
 * and passes web's own gates against what the tab shows when it runs.
 */
export function BrowserExtensionsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly releases: ReturnType<typeof useBrowserExtensionReleases>;
  readonly tab: PreviewSessionSnapshot;
  readonly streaming: boolean;
  readonly control: PreviewStreamControl | null;
  readonly visible: boolean;
  readonly stream: () => MobileBrowserStream | null;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props;
  const prepared = usePreparedConnection(environmentId);
  const connection = Option.isSome(prepared) ? prepared.value : null;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const state: MobileBrowserState = {
    tab: mobileBrowserTab(props.tab),
    connection,
    streaming: props.streaming,
    control: props.control,
    canOperate,
    visible: props.visible,
  };
  const binding = mobileBrowserBinding(environmentId, threadId, state);
  // A new tab, connection or set of admitted releases mounts the page afresh; a stream restarting
  // keeps it, and only refuses the actions begun on the old stream.
  const lifetimeKey = mobileBrowserLifetimeKey(
    environmentId,
    threadId,
    binding?.runtimeTabId ?? null,
    props.releases.admitted,
  );
  const [lifetime, setLifetime] = useState(() => ({
    key: lifetimeKey,
    connection,
    generation: nextGeneration(),
  }));
  let current = lifetime;
  if (lifetime.key !== lifetimeKey || lifetime.connection !== connection) {
    current = { key: lifetimeKey, connection, generation: nextGeneration() };
    setLifetime(current);
  }
  const committed = { state, binding, navigation: props.releases.navigation };
  const [live] = useState(() => createBrowserHostLive(committed));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- actions already in flight re-check the committed tab state, so they hear every change
  useLayoutEffect(() => live.set(committed));
  if (binding === null || props.releases.admitted.length === 0) return null;
  const data = mobileBrowserViewData(state, binding);
  const generation = String(current.generation);
  const mount = browserMount({
    scope: { environmentId, projectId: null, threadId },
    tabId: props.tab.tabId,
    generation,
    data,
    admitted: props.releases.admitted,
  });
  return (
    <PluginRuntimeView
      key={generation}
      environmentId={environmentId}
      mount={mount}
      handlers={capabilityHandlers(mount, {
        browser: {
          binding,
          read: live.read,
          stream: props.stream,
          denies: (url) => live.read().navigation.denies(url),
          subscribe: live.subscribe,
        },
      })}
      browserData={data}
      boxed
      label={gt`Extensions`}
    />
  );
}
