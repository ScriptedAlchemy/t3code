import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost, type PluginRuntimeHostState } from "./host.ts";
import type { PluginRuntimeInbound, PullRequestCodeViewMount } from "./protocol.ts";
import { pluginRuntimeDelivery } from "./protocol.ts";
import { pullRequestCodeViewHandlers } from "./pullRequestCodeView.ts";

const operation = {
  pluginId: "t3/tracedecay",
  releaseId: "1",
  hostApiVersion: "1",
  localId: "graph",
  version: "1",
  scope: "thread",
  access: "read",
} as const;

const mount = (overrides: Partial<PullRequestCodeViewMount> = {}): PullRequestCodeViewMount => ({
  surface: "pull-request.code-view",
  contributionId: "t3/pr-lens/diagrams",
  props: {
    environmentId: "env",
    url: "https://github.com/o/r/pull/1",
    headOid: "a".repeat(40),
    commitOid: null,
    files: [{ path: "src/a.ts", additions: 1, deletions: 0, unresolvedThreads: 0 }],
    hasMoreFiles: false,
    reviewThreadsTruncated: false,
  },
  featureContext: {
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    operations: [operation],
  },
  canQueryProjectCode: false,
  ...overrides,
});

/** Connects a real runtime client to a real host, as the WebView would. */
function connect(input: { readonly mount: PullRequestCodeViewMount; readonly reads?: unknown[] }) {
  const states: PluginRuntimeHostState[] = [];
  const reveals: unknown[] = [];
  const pendingReads: Array<() => void> = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount: input.mount,
    theme: "dark",
    locale: "en",
    handlers: () =>
      pullRequestCodeViewHandlers({
        commitOid: null,
        headOid: "a".repeat(40),
        readChangedFile: async (path) =>
          path === "src/a.ts" ? { text: "export {};\n", newObjectId: undefined } : null,
        reveal: async (path, position) => {
          reveals.push({ path, position });
          return "accepted";
        },
        projectCode: {
          freshness: false,
          affected: false,
          query: async () => ({ ok: true, value: 1 }),
        },
        readFeature: (_operation, value, signal) =>
          new Promise((resolve) => {
            input.reads?.push(value);
            const settle = () => resolve({ ok: true, value });
            if (value === "hold") {
              pendingReads.push(settle);
              signal.addEventListener("abort", () => resolve({ ok: false, code: "cancelled" }));
            } else settle();
          }),
      }),
    send: (message: PluginRuntimeInbound) => {
      // Round-trip through the exact script the native view injects.
      const script = pluginRuntimeDelivery(message);
      const data = JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!);
      client.receive(data);
    },
    onState: (state) => states.push(state),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  return { host, client, states, reveals, pendingReads };
}

describe("plugin runtime bridge", () => {
  it("mounts once the page is ready and answers the code view's methods", async () => {
    const { client, states, reveals } = connect({ mount: mount() });
    const mounted: unknown[] = [];
    client.onMount((message) => mounted.push(message.mount.surface));
    client.post({ _tag: "ready" });
    expect(mounted).toEqual(["pull-request.code-view"]);
    expect(await client.request("pullRequest.readRevisionFile", { path: "src/a.ts" })).toEqual({
      status: "ok",
      revision: null,
      text: "export {};\n",
    });
    expect(await client.request("pullRequest.readRevisionFile", { path: "nope" })).toEqual({
      status: "unavailable",
    });
    expect(
      await client.request("pullRequest.revealLocation", {
        path: "src/a.ts",
        position: { side: "right", line: 3 },
      }),
    ).toEqual({ status: "accepted" });
    expect(reveals).toEqual([{ path: "src/a.ts", position: { side: "right", line: 3 } }]);
    client.post({ _tag: "mounted" });
    expect(states.at(-1)).toEqual({ status: "mounted" });
  });

  it("refuses operations the mount did not offer and queries it may not make", async () => {
    const reads: unknown[] = [];
    const { client } = connect({ mount: mount(), reads });
    expect(await client.request("feature.read", { operation, input: 1 })).toEqual({
      ok: true,
      value: 1,
    });
    expect(
      await client.request("feature.read", {
        operation: { ...operation, pluginId: "t3/other" },
        input: 2,
      }),
    ).toEqual({ ok: false, code: "forbidden" });
    expect(await client.request("projectCode.query", { input: {} })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(reads).toEqual([1]);
  });

  it("refuses malformed requests and ignores unknown messages", async () => {
    const { client, host } = connect({ mount: mount({ featureContext: null }) });
    expect(
      await client.request("pullRequest.readRevisionFile", { path: "", extra: true } as never),
    ).toEqual({ ok: false, code: "invalid-input" });
    expect(() =>
      host.receive('{"_tag":"request","id":1,"method":"rpc.any","params":{}}'),
    ).not.toThrow();
    expect(() => host.receive("not json")).not.toThrow();
  });

  it("cancels pending work when the page aborts or the view leaves", async () => {
    const reads: unknown[] = [];
    const { client, host } = connect({ mount: mount(), reads });
    const aborted = new AbortController();
    const first = client.request("feature.read", { operation, input: "hold" }, aborted.signal);
    aborted.abort();
    expect(await first).toEqual({ ok: false, code: "cancelled" });
    const second = client.request("feature.read", { operation, input: "hold" });
    host.dispose();
    let settled = false;
    void second.then(() => (settled = true));
    await Promise.resolve();
    // A disposed host never answers: the page that asked is gone with it.
    expect(settled).toBe(false);
  });
});
