import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import {
  createPluginRuntimeHost,
  pluginRuntimeFrameInsets,
  type PluginRuntimeHostState,
} from "./host.ts";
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
function connect(input: {
  readonly mount: PullRequestCodeViewMount;
  readonly reads?: unknown[];
  readonly shown?: () => boolean;
}) {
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
        isShown: () => input.shown?.() ?? true,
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

  it("answers stale to a reveal once the view is no longer shown", async () => {
    let shown = true;
    const { client, reveals } = connect({ mount: mount(), shown: () => shown });
    client.post({ _tag: "ready" });
    shown = false;
    expect(await client.request("pullRequest.revealLocation", { path: "src/a.ts" })).toEqual({
      status: "stale",
    });
    expect(reveals).toEqual([]);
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

describe("a mounted code view's data", () => {
  const project = { ...operation, localId: "map", scope: "project" } as const;
  const data = (overrides: Partial<PullRequestCodeViewMount> = {}) => {
    const { props, featureContext, canQueryProjectCode } = mount(overrides);
    return { props, featureContext, canQueryProjectCode };
  };
  const moreFiles = {
    ...mount().props,
    files: [
      ...mount().props.files,
      { path: "src/b.ts", additions: 2, deletions: 1, unresolvedThreads: 0 },
    ],
    hasMoreFiles: true,
  };

  it("reaches the mounted page as an update, and a page that loads later as its mount", () => {
    const { client, host } = connect({ mount: mount() });
    const mounted: unknown[] = [];
    const updates: unknown[] = [];
    client.onMount((message) => mounted.push(message.mount));
    // Data that changes while the page still loads is not sent: the mount will carry it.
    host.codeView(data({ props: { ...mount().props, title: "Fix the cache" } }));
    client.post({ _tag: "ready" });
    expect(mounted).toEqual([mount({ props: { ...mount().props, title: "Fix the cache" } })]);
    client.onCodeView((next) => updates.push(next));
    expect(updates).toEqual([]);

    host.codeView(data({ props: moreFiles }));
    expect(updates).toEqual([data({ props: moreFiles })]);
    expect(mounted).toHaveLength(1);
    // The page reloads, as after iOS ends its process: it mounts with what applies now.
    client.post({ _tag: "ready" });
    expect(mounted.at(-1)).toEqual(mount({ props: moreFiles }));
  });

  it("hands a view that subscribes late the data sent while the page composed its plugins", () => {
    const { client, host } = connect({ mount: mount() });
    client.post({ _tag: "ready" });
    host.codeView(data({ props: moreFiles }));
    const updates: unknown[] = [];
    client.onCodeView((next) => updates.push(next));
    expect(updates).toEqual([data({ props: moreFiles })]);
  });

  it("drops data of another head or commit, which needs a new page", () => {
    const { client, host } = connect({ mount: mount() });
    const mounted: unknown[] = [];
    const updates: unknown[] = [];
    client.onMount((message) => mounted.push(message.mount));
    client.post({ _tag: "ready" });
    client.onCodeView((next) => updates.push(next));
    host.codeView(data({ props: { ...moreFiles, headOid: "b".repeat(40) } }));
    host.codeView(data({ props: { ...moreFiles, commitOid: "c".repeat(40) } }));
    host.codeView(data({ props: { ...moreFiles, environmentId: "other" } }));
    expect(updates).toEqual([]);
    client.post({ _tag: "ready" });
    expect(mounted.at(-1)).toEqual(mount());
  });

  it("answers calls by the grants it holds now, not the ones it mounted with", async () => {
    const reads: unknown[] = [];
    const { client, host } = connect({ mount: mount({ featureContext: null }), reads });
    client.post({ _tag: "ready" });
    const read = () => client.request("feature.read", { operation: project, input: 1 });
    const query = () => client.request("projectCode.query", { input: { operation: "freshness" } });
    expect(await read()).toEqual({ ok: false, code: "forbidden" });
    expect(await query()).toEqual({ ok: false, code: "forbidden" });

    // The plugin's reads arrive once the client has read its contributions, and a grant is given.
    host.codeView(
      data({
        featureContext: {
          scope: { environmentId: "env", projectId: "p", threadId: null },
          operations: [project],
        },
        canQueryProjectCode: true,
      }),
    );
    expect(await read()).toEqual({ ok: true, value: 1 });
    expect(await query()).toEqual({ ok: false, code: "incompatible" });

    // Both are withdrawn again: the page that mounted without them is refused as before.
    host.codeView(data({ featureContext: null }));
    expect(await read()).toEqual({ ok: false, code: "forbidden" });
    expect(await query()).toEqual({ ok: false, code: "forbidden" });
    expect(reads).toEqual([1]);
  });
});

describe("a code view on a server whose runtime page is older", () => {
  const current = mount({
    props: { ...mount().props, title: "Fix the cache", description: "Why." },
    featureContext: {
      scope: { environmentId: "env", projectId: "p", threadId: null },
      operations: [{ ...operation, localId: "map", scope: "project" }],
    },
  });
  /** What a phone mounted before it could send a title, a description or reads without a thread. */
  const older = mount({ featureContext: null });
  const data = ({ props, featureContext, canQueryProjectCode } = current) => ({
    props,
    featureContext,
    canQueryProjectCode,
  });

  /** A host whose page the test plays, message by message. */
  function open() {
    const sent: PluginRuntimeInbound[] = [];
    const states: PluginRuntimeHostState[] = [];
    let stale = 0;
    const host = createPluginRuntimeHost({
      mount: current,
      theme: "dark",
      locale: "en",
      handlers: () => ({}),
      send: (message) => sent.push(message),
      onState: (state) => states.push(state),
      onStale: () => (stale += 1),
    });
    const post = (message: object) => host.receive(JSON.stringify(message));
    return { host, sent, states, post, stale: () => stale };
  }
  const refuse = { _tag: "failed", reason: "incompatible" };

  it("mounts the page again without the fields it cannot read, so the view still opens", () => {
    const { host, sent, states, post } = open();
    post({ _tag: "ready" });
    post(refuse);
    expect(sent).toEqual([
      { _tag: "mount", mount: current, theme: "dark", locale: "en" },
      { _tag: "mount", mount: older, theme: "dark", locale: "en" },
    ]);
    post({ _tag: "mounted" });
    expect(states).toEqual([{ status: "loading" }, { status: "mounted" }]);
    // It holds no reads, so none is answered, whatever the page names.
    post({
      _tag: "request",
      id: 0,
      method: "feature.read",
      params: { operation: current.featureContext!.operations[0], input: 1 },
    });
    expect(sent.at(-1)).toEqual({
      _tag: "response",
      id: 0,
      result: { ok: false, code: "forbidden" },
    });
    host.dispose();
  });

  it("loads the page again when what it shows changed, since it takes no data after its mount", () => {
    const { host, sent, post, stale } = open();
    post({ _tag: "ready" });
    post(refuse);
    post({ _tag: "mounted" });
    sent.length = 0;
    // A title, a description or the plugin's reads change nothing an older page shows.
    host.codeView(data({ ...current, props: { ...current.props, title: "Renamed" } }));
    host.codeView(data({ ...current, featureContext: null }));
    expect(stale()).toBe(0);
    const more = {
      ...current.props,
      files: [
        ...current.props.files,
        { path: "src/b.ts", additions: 2, deletions: 1, unresolvedThreads: 0 },
      ],
    };
    host.codeView(data({ ...current, props: more }));
    expect(stale()).toBe(1);
    expect(sent).toEqual([]);
    // The view's new web view loads the page, which mounts as the older form of the data now.
    host.loadStarted();
    post({ _tag: "ready" });
    expect(sent).toEqual([
      {
        _tag: "mount",
        mount: mount({ props: { ...mount().props, files: more.files }, featureContext: null }),
        theme: "dark",
        locale: "en",
      },
    ]);
    host.dispose();
  });

  it("fails a page that refuses the older mount too, or that refuses after it mounted", () => {
    const twice = open();
    twice.post({ _tag: "ready" });
    twice.post(refuse);
    twice.post(refuse);
    expect(twice.sent).toHaveLength(2);
    expect(twice.states.at(-1)).toEqual({ status: "failed", reason: "incompatible" });

    const late = open();
    late.post({ _tag: "ready" });
    late.post({ _tag: "mounted" });
    late.post(refuse);
    expect(late.sent).toHaveLength(1);
    expect(late.states.at(-1)).toEqual({ status: "failed", reason: "incompatible" });

    // Any other failure is the page's own, and no other surface is mounted twice.
    const crashed = open();
    crashed.post({ _tag: "ready" });
    crashed.post({ _tag: "failed", reason: "crashed" });
    expect(crashed.sent).toHaveLength(1);
    expect(crashed.states.at(-1)).toEqual({ status: "failed", reason: "crashed" });
    twice.host.dispose();
    late.host.dispose();
    crashed.host.dispose();
  });
});

describe("pluginRuntimeFrameInsets", () => {
  // Measured on iOS: a phone's stack (compact width) and an iPad split view's detail column
  // (expanded width), whose bar is shorter and whose bottom is only the home indicator.
  const compact = { barOverlap: 103, bottomInset: 34 };
  const expanded = { barOverlap: 74, bottomInset: 20 };
  const edge = { ...compact, edgeToEdge: true };

  it.each([
    ["compact", compact, 0, { paddingTop: 103, paddingBottom: 34 }],
    ["compact with the keyboard up", compact, 336, { paddingTop: 103, paddingBottom: 336 }],
    ["expanded", expanded, 0, { paddingTop: 74, paddingBottom: 20 }],
    ["expanded with the keyboard up", expanded, 398, { paddingTop: 74, paddingBottom: 398 }],
    // A hardware or floating keyboard reports no height and covers nothing.
    ["expanded with a hardware keyboard", expanded, 0, { paddingTop: 74, paddingBottom: 20 }],
    // A live view draws to the screen's edge, and still ends at a keyboard over it.
    ["an edge-to-edge page", edge, 0, { paddingTop: 103, paddingBottom: 0 }],
    [
      "an edge-to-edge page with the keyboard up",
      edge,
      336,
      { paddingTop: 103, paddingBottom: 336 },
    ],
  ] as const)(
    "keeps the page clear of the bar and bottom edge at %s",
    (_, frame, keyboard, expected) => {
      expect(pluginRuntimeFrameInsets({ ...frame, keyboardHeight: keyboard })).toStrictEqual(
        expected,
      );
    },
  );

  it("leaves the sides to the page at every width", () => {
    for (const frame of [compact, expanded])
      expect(Object.keys(pluginRuntimeFrameInsets({ ...frame, keyboardHeight: 0 }))).toStrictEqual([
        "paddingTop",
        "paddingBottom",
      ]);
  });

  it("pads the page's sides by the web view's own safe area", async () => {
    const { readFile } = await import("node:fs/promises");
    const page = await readFile(
      new URL("../../../../apps/web/plugin-runtime.html", import.meta.url),
      "utf8",
    );
    expect(page).toContain("viewport-fit=cover");
    expect(page).toMatch(/id="t3-plugin-runtime"[^>]*padding-left: env\(safe-area-inset-left\)/);
    expect(page).toMatch(/id="t3-plugin-runtime"[^>]*padding-right: env\(safe-area-inset-right\)/);
  });
});
