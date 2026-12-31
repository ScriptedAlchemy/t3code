import {
  type PluginRuntimeHost,
  type PluginRuntimeHostState,
  runtimePageLoadFailure,
} from "@t3tools/client-runtime/pluginRuntime/host";

import type { PostToPage, RunScript } from "../../ui/WebView.tsx";

/**
 * The native web view's events for one runtime page, bound to its host. Host messages reach only
 * the view attached now, and a view that goes away (closed, disconnected or replaced after a
 * failure) takes its page's pending host work with it.
 */
export function pluginRuntimeWebViewEvents(input: {
  readonly setState: (state: PluginRuntimeHostState) => void;
}) {
  let host: PluginRuntimeHost | null = null;
  let run: RunScript | null = null;
  return {
    /** The page's host while the view is mounted, or null once it has left. */
    setHost: (next: PluginRuntimeHost | null) => {
      host = next;
    },
    /** Runs a host delivery script in the attached page, or drops it while none is attached. */
    deliver: (script: string) => run?.(script),
    onAttach: (_post: PostToPage, runScript: RunScript) => {
      run = runScript;
      return () => {
        // A replaced view's late cleanup must not cut off the view that replaced it.
        if (run !== runScript) return;
        run = null;
        host?.detach();
      };
    },
    onMessage: (data: string) => host?.receive(data),
    onLoadError: (status: number) =>
      input.setState({ status: "failed", reason: runtimePageLoadFailure(status) }),
    onTerminate: () => input.setState({ status: "failed", reason: "crashed" }),
  };
}
