import {
  type PluginRuntimeHost,
  type PluginRuntimeHostState,
  recordedPageState,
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
  let connected = true;
  const record = (state: PluginRuntimeHostState) =>
    input.setState(recordedPageState(state, connected));
  // The host ends the load, so its deadline cannot later replace what the web view reported.
  const fail = (reason: Extract<PluginRuntimeHostState, { status: "failed" }>["reason"]) =>
    host ? host.fail(reason) : record({ status: "failed", reason });
  return {
    /** Records what the host reports of the page, as the view shows it. */
    record,
    /** Whether the environment is connected now. A page that fails while it is away loads again. */
    setConnected: (next: boolean) => {
      connected = next;
    },
    /** The page's host while the view is mounted, or null once it has left. */
    setHost: (next: PluginRuntimeHost | null) => {
      host = next;
      // A web view can attach before the host exists; its load is bounded once the host does.
      if (run !== null) next?.loadStarted();
    },
    /** Runs a host delivery script in the attached page, or drops it while none is attached. */
    deliver: (script: string) => run?.(script),
    onAttach: (_post: PostToPage, runScript: RunScript) => {
      run = runScript;
      host?.loadStarted();
      return () => {
        // A replaced view's late cleanup must not cut off the view that replaced it.
        if (run !== runScript) return;
        run = null;
        host?.detach();
      };
    },
    onMessage: (data: string) => host?.receive(data),
    onLoadError: (status: number) => fail(runtimePageLoadFailure(status)),
    onTerminate: () => fail("crashed"),
  };
}
