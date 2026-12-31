import { useAtomValue } from "@effect/atom-react";
import {
  createPluginRuntimeHost,
  type PluginRuntimeHandlers,
  type PluginRuntimeHost,
  type PluginRuntimeHostState,
} from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  pluginRuntimeUrl,
  type PluginRuntimeMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { environmentSession } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useAppearance, useTheme } from "../../ui/theme.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";

/**
 * A plugin's browser contribution, rendered by the server's plugin runtime page. The page holds no
 * session: it reaches this client only through the bridge, which answers what the mounted surface
 * may ask and nothing else. Give it a key per mount; a new mount needs a new page.
 */
export function PluginRuntimeView(props: {
  readonly environmentId: EnvironmentId;
  readonly mount: PluginRuntimeMount;
  readonly handlers: PluginRuntimeHandlers;
  readonly label: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const appearance = useAppearance();
  const connection = Option.getOrNull(
    useAtomValue(environmentSession.preparedConnectionValueAtom(props.environmentId)),
  );
  const runtimeUrl = connection === null ? null : pluginRuntimeUrl(connection.httpBaseUrl);
  const handlers = useRef(props.handlers);
  // Answers reach the latest review data, not the data at mount.
  useLayoutEffect(() => {
    handlers.current = props.handlers;
  });
  const run = useRef<RunScript | null>(null);
  const host = useRef<PluginRuntimeHost | null>(null);
  const [state, setState] = useState<PluginRuntimeHostState>({ status: "loading" });
  const start = useEffectEvent(() =>
    createPluginRuntimeHost({
      mount: props.mount,
      theme: appearance,
      locale,
      handlers: () => handlers.current,
      send: (message) => run.current?.(pluginRuntimeDelivery(message)),
      onState: setState,
    }),
  );
  // One bridge per mounted page; leaving ends its pending host work.
  useEffect(() => {
    const created = start();
    host.current = created;
    return () => {
      created.dispose();
      host.current = null;
    };
  }, []);

  if (runtimeUrl === null || state.status === "failed")
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text fontSize={15} color={theme.secondary} textAlign="center">
          {runtimeUrl === null
            ? m(msg`Connect to this environment to open ${{ name: props.label }}.`)
            : state.status === "failed" && state.reason === "unavailable"
              ? m(msg`${{ name: props.label }} isn't running on this environment.`)
              : m(
                  msg`${{ name: props.label }} couldn't load. Check that the plugin is running and try again.`,
                )}
        </Text>
      </View>
    );
  return (
    <View layout={{ flex: 1 }}>
      <WebView
        source={{ url: runtimeUrl }}
        ephemeral
        onAttach={(_post, runScript) => {
          run.current = runScript;
          return () => {
            run.current = null;
          };
        }}
        onMessage={(data) => host.current?.receive(data)}
        onLoadError={() => setState({ status: "failed", reason: "load-failed" })}
        onTerminate={() => setState({ status: "failed", reason: "crashed" })}
        layout={{ flex: 1 }}
      />
      {state.status === "mounted" ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ background: theme.screen }}
        >
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}
