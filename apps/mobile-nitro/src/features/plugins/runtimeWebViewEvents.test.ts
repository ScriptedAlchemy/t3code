import {
  createPluginRuntimeHost,
  type PluginRuntimeHostState,
} from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
  type PullRequestCodeViewMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { describe, expect, it } from "@rstest/core";

import { pluginRuntimeWebViewEvents } from "./runtimeWebViewEvents.ts";

const operation = {
  pluginId: "t3/tracedecay",
  releaseId: "1",
  hostApiVersion: "1",
  localId: "graph",
  version: "1",
  scope: "thread",
  access: "read",
} as const;
const mount: PullRequestCodeViewMount = {
  surface: "pull-request.code-view",
  contributionId: "t3/pr-lens/diagrams",
  props: {
    environmentId: "env",
    url: "https://github.com/o/r/pull/1",
    headOid: null,
    commitOid: null,
    files: [],
    hasMoreFiles: false,
    reviewThreadsTruncated: false,
  },
  featureContext: {
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    operations: [operation],
  },
  canQueryProjectCode: false,
};

/** The Nitro view's events wired to a real host, as PluginRuntimeView wires them. */
function setup() {
  const states: PluginRuntimeHostState[] = [];
  const reads: Array<{ signal: AbortSignal; settle: (value: unknown) => void }> = [];
  const events = pluginRuntimeWebViewEvents({ setState: (state) => states.push(state) });
  const host = createPluginRuntimeHost({
    mount,
    theme: "dark",
    locale: "en",
    handlers: () => ({
      "feature.read": (_params, signal) => new Promise((settle) => reads.push({ signal, settle })),
    }),
    send: (message) => events.deliver(pluginRuntimeDelivery(message)),
    onState: (state) => states.push(state),
  });
  events.setHost(host);
  /** A native view: the messages delivered into its page, decoded. */
  const view = () => {
    const delivered: PluginRuntimeInbound[] = [];
    const run = (script: string) =>
      delivered.push(JSON.parse(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!)));
    return { delivered, detach: events.onAttach(() => {}, run) };
  };
  const post = (message: unknown) => events.onMessage(JSON.stringify(message));
  return { events, states, reads, view, post };
}

const flush = async () => {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
};

describe("Nitro plugin runtime web view events", () => {
  it("keeps a replacing view attached when the replaced view's cleanup runs late, and ends its work once it goes", async () => {
    const t = setup();
    const replaced = t.view();
    const current = t.view();
    t.post({ _tag: "ready" });
    t.post({ _tag: "request", id: 0, method: "feature.read", params: { operation, input: 1 } });
    expect(current.delivered.map(({ _tag }) => _tag)).toEqual(["mount"]);
    expect(replaced.delivered).toEqual([]);

    replaced.detach?.();
    expect(t.reads[0]!.signal.aborted).toBe(false);
    t.reads[0]!.settle({ ok: true, value: 1 });
    await flush();
    expect(current.delivered.at(-1)).toEqual({
      _tag: "response",
      id: 0,
      result: { ok: true, value: 1 },
    });

    // Closing or disconnecting removes the view: its page's pending work ends with it.
    t.post({ _tag: "request", id: 1, method: "feature.read", params: { operation, input: 2 } });
    current.detach?.();
    expect(t.reads[1]!.signal.aborted).toBe(true);
    t.reads[1]!.settle({ ok: true, value: 2 });
    await flush();
    expect(current.delivered).toHaveLength(2);
  });

  it.each([
    ["a server error", 500, "load-failed"],
    ["a server that predates the runtime page", 404, "incompatible"],
  ] as const)("fails the page after %s as %s", (_, status, reason) => {
    const t = setup();
    t.events.onLoadError(status);
    expect(t.states).toEqual([{ status: "failed", reason }]);
  });

  it("fails the page as crashed when its renderer ends", () => {
    const t = setup();
    t.events.onTerminate();
    expect(t.states).toEqual([{ status: "failed", reason: "crashed" }]);
  });
});
