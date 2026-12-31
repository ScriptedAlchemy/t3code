import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { createPluginRuntimeClient, type PluginRuntimeClient } from "./client.ts";
import {
  createPluginRuntimeHost,
  type PluginRuntimeHandlers,
  type PluginRuntimeHostState,
} from "./host.ts";
import { PLUGIN_RUNTIME_READY_DEADLINE_MS } from "./pageHandshake.ts";
import type {
  CommandMount,
  LinkedItemsViewData,
  PluginRuntimeInbound,
  PluginRuntimeMount,
  PullRequestCodeViewMount,
  ViewMount,
} from "./protocol.ts";

// Lifecycle regressions for the embedded plugin runtime bridge that both mobile clients'
// PluginRuntimeView hosts: page loads and reloads, view unmount, cancellation, and late replies.

const operation = {
  pluginId: "t3/tracedecay",
  releaseId: "1",
  hostApiVersion: "1",
  localId: "graph",
  version: "1",
  scope: "thread",
  access: "read",
} as const;

const codeView: PullRequestCodeViewMount = {
  surface: "pull-request.code-view",
  contributionId: "t3/pr-lens/diagrams",
  props: {
    environmentId: "env",
    url: "https://github.com/o/r/pull/1",
    headOid: "a".repeat(40),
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

const rows = (...titles: string[]): LinkedItemsViewData => ({
  items: titles.map((title) => ({ id: title, title, kind: "pull-request" as const })),
});

const linkedItems: ViewMount = {
  surface: "view",
  view: "thread.linked-items",
  scope: { environmentId: "env", projectId: "p", threadId: "t" },
  data: rows("first"),
  admitted: [{ pluginId: "t3/pr-lens", releaseId: "1" }],
};

type Read = {
  readonly input: unknown;
  readonly signal: AbortSignal;
  readonly settle: (value: unknown) => void;
  readonly fail: () => void;
};

/**
 * A host wired to the page currently loaded in the view. `load` swaps in a fresh page whose
 * request ids start again at zero, as a reloaded WebView's would.
 */
function harness(mount: PluginRuntimeMount = codeView) {
  const reads: Read[] = [];
  const sent: PluginRuntimeInbound[] = [];
  const states: PluginRuntimeHostState[] = [];
  const arrangements: unknown[] = [];
  const sizes: number[] = [];
  let page: PluginRuntimeClient | null = null;
  const read: NonNullable<PluginRuntimeHandlers["feature.read"]> = ({ input }, signal) =>
    new Promise((resolve, reject) => {
      reads.push({ input, signal, settle: resolve, fail: () => reject(new Error("failed")) });
    });
  let handlers: PluginRuntimeHandlers = {
    "feature.read": read,
    "pullRequest.readRevisionFile": async () => ({ status: "unavailable" }),
    "pullRequest.revealLocation": async () => ({ status: "accepted" }),
    "projectCode.query": async () => ({ ok: false, code: "forbidden" }),
  };
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => handlers,
    send(message) {
      sent.push(message);
      // Before a page loads, the view has nowhere to deliver a message.
      page?.receive(JSON.stringify(message));
    },
    onState: (state) => states.push(state),
    onArrangement: (arrangement) => arrangements.push(arrangement),
    onSize: (height) => sizes.push(height),
  });
  // A web view starting to load the page, as both views report it.
  const load = () => {
    host.loadStarted();
    page = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    return page;
  };
  return {
    host,
    reads,
    sent,
    states,
    arrangements,
    sizes,
    load,
    setHandlers(next: Partial<PluginRuntimeHandlers>) {
      handlers = { ...handlers, ...next };
    },
  };
}

/** Lets settled handler promises reach the page through the bridge. */
const flush = async () => {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
};

describe("embedded plugin runtime lifecycle", () => {
  it("restyles a mounted page in place, keeping its pending work, and mounts later loads in the new theme", async () => {
    const t = harness();
    const page = t.load();
    const themes: string[] = [];
    page.onMount((message) => themes.push(`mount:${message.theme}`));
    page.onTheme((theme) => themes.push(theme));
    t.host.setTheme("dark");
    page.post({ _tag: "ready" });
    const pending = page.request("feature.read", { operation, input: "held" });
    t.host.setTheme("light");
    t.host.setTheme("light");
    t.host.setTheme("dark");
    expect(themes).toEqual(["mount:dark", "light", "dark"]);
    expect(t.reads[0]!.signal.aborted).toBe(false);
    t.reads[0]!.settle({ ok: true, value: "kept" });
    expect(await pending).toEqual({ ok: true, value: "kept" });

    const reloaded = t.load();
    reloaded.onMount((message) => themes.push(`reload:${message.theme}`));
    reloaded.post({ _tag: "ready" });
    expect(themes.at(-1)).toBe("reload:dark");
  });

  it("leaves nothing running and answers nothing once the view unmounts", async () => {
    const t = harness();
    const page = t.load();
    page.post({ _tag: "ready" });
    let settled = false;
    void page.request("feature.read", { operation, input: "held" }).then(() => (settled = true));
    expect(t.reads).toHaveLength(1);
    const before = t.sent.length;

    t.host.dispose();
    t.host.dispose();
    expect(t.reads[0]!.signal.aborted).toBe(true);
    t.reads[0]!.settle({ ok: true, value: "late" });
    await flush();
    expect(settled).toBe(false);

    // A page message that was already queued when the view left is ignored.
    t.host.receive(JSON.stringify({ _tag: "ready" }));
    t.host.receive(JSON.stringify({ _tag: "request", id: 7, method: "feature.read", params: {} }));
    t.host.update(rows("after unmount"));
    expect(t.sent).toHaveLength(before);
    expect(t.reads).toHaveLength(1);
  });

  it("cancels the page's aborted request and drops the handler's later answer", async () => {
    const t = harness();
    const page = t.load();
    const caller = new AbortController();
    const abandoned = page.request("feature.read", { operation, input: "a" }, caller.signal);
    const kept = page.request("feature.read", { operation, input: "b" });
    caller.abort();
    expect(t.reads[0]!.signal.aborted).toBe(true);
    expect(t.reads[1]!.signal.aborted).toBe(false);
    expect(await abandoned).toEqual({ ok: false, code: "cancelled" });

    t.reads[0]!.settle({ ok: true, value: "a" });
    t.reads[1]!.settle({ ok: true, value: "b" });
    expect(await kept).toEqual({ ok: true, value: "b" });
    await flush();
    expect(t.sent.filter((message) => message._tag === "response")).toEqual([
      { _tag: "response", id: 0, result: { ok: false, code: "cancelled" } },
      { _tag: "response", id: 1, result: { ok: true, value: "b" } },
    ]);

    // Aborting after the answer arrived posts no cancel and changes nothing.
    const done = new AbortController();
    const answered = page.request("feature.read", { operation, input: "c" }, done.signal);
    t.reads[2]!.settle({ ok: true, value: "c" });
    expect(await answered).toEqual({ ok: true, value: "c" });
    done.abort();
    t.host.receive(JSON.stringify({ _tag: "cancel", id: 2 }));
    await flush();
    expect(t.sent.filter((message) => message._tag === "response")).toHaveLength(3);
  });

  it("reports a handler that fails after cancellation as cancelled, and one that fails alone as unavailable", async () => {
    const t = harness();
    const page = t.load();
    const caller = new AbortController();
    const cancelled = page.request("feature.read", { operation, input: 1 }, caller.signal);
    const broken = page.request("feature.read", { operation, input: 2 });
    caller.abort();
    t.reads[0]!.fail();
    t.reads[1]!.fail();
    expect(await cancelled).toEqual({ ok: false, code: "cancelled" });
    expect(await broken).toEqual({ ok: false, code: "unavailable" });
    await flush();
    expect(t.sent.at(-2)).toEqual({
      _tag: "response",
      id: 0,
      result: { ok: false, code: "cancelled" },
    });
  });

  it("ignores duplicate and unknown answers on the page side", async () => {
    const t = harness();
    const page = t.load();
    const first = page.request("feature.read", { operation, input: 1 });
    page.receive(JSON.stringify({ _tag: "response", id: 0, result: "first" }));
    page.receive(JSON.stringify({ _tag: "response", id: 0, result: "duplicate" }));
    page.receive(JSON.stringify({ _tag: "response", id: 99, result: "unknown" }));
    expect(await first).toBe("first");
    const second = page.request("feature.read", { operation, input: 2 });
    page.receive(JSON.stringify({ _tag: "response", id: 1, result: "second" }));
    expect(await second).toBe("second");
  });

  it("frees capacity as held requests finish or are cancelled", async () => {
    const t = harness();
    const page = t.load();
    const callers = Array.from({ length: 32 }, () => new AbortController());
    const held = callers.map((caller, index) =>
      page.request("feature.read", { operation, input: index }, caller.signal),
    );
    expect(await page.request("feature.read", { operation, input: "over" })).toEqual({
      ok: false,
      code: "busy",
    });
    callers[0]!.abort();
    t.reads[0]!.settle({ ok: true, value: 0 });
    await held[0];
    await flush();
    const admitted = page.request("feature.read", { operation, input: "admitted" });
    expect(t.reads.at(-1)!.input).toBe("admitted");
    t.reads.at(-1)!.settle({ ok: true, value: "admitted" });
    expect(await admitted).toEqual({ ok: true, value: "admitted" });
    t.host.dispose();
  });

  it("answers each request with the handlers the view holds when it arrives", async () => {
    const t = harness();
    const page = t.load();
    expect(await page.request("pullRequest.readRevisionFile", { path: "a.ts" })).toEqual({
      status: "unavailable",
    });
    t.setHandlers({
      "pullRequest.readRevisionFile": async () => ({ status: "ok", revision: null, text: "x" }),
    });
    expect(await page.request("pullRequest.readRevisionFile", { path: "a.ts" })).toEqual({
      status: "ok",
      revision: null,
      text: "x",
    });
  });

  it("forwards page state, size and a view's arrangement, and keeps a code view from arranging", () => {
    const view = harness(linkedItems);
    const viewPage = view.load();
    viewPage.post({ _tag: "ready" });
    viewPage.post({ _tag: "arrangement", arrangement: { hiddenIds: ["first"] } });
    viewPage.post({ _tag: "size", height: 120 });
    viewPage.post({ _tag: "failed", reason: "crashed" });
    expect(view.arrangements).toEqual([{ hiddenIds: ["first"] }]);
    expect(view.sizes).toEqual([120]);
    expect(view.states).toEqual([{ status: "loading" }, { status: "failed", reason: "crashed" }]);

    const code = harness();
    const codePage = code.load();
    codePage.post({ _tag: "arrangement", arrangement: { hiddenIds: ["x"] } });
    code.host.update(rows("ignored"));
    expect(code.arrangements).toEqual([]);
    expect(code.sent).toEqual([]);
  });

  it("mounts a reloaded page again with the same theme and locale", () => {
    const t = harness();
    const surfaces: string[] = [];
    t.load().onMount((message) => surfaces.push(`${message.theme}/${message.locale}`));
    t.host.receive(JSON.stringify({ _tag: "ready" }));
    t.load().onMount((message) => surfaces.push(`reloaded ${message.theme}/${message.locale}`));
    t.host.receive(JSON.stringify({ _tag: "ready" }));
    expect(surfaces).toEqual(["light/en", "reloaded light/en"]);
  });

  it("cancels the previous page load's work and keeps its late answers from the reloaded page", async () => {
    const t = harness();
    const before = t.load();
    before.post({ _tag: "ready" });
    void before.request("feature.read", { operation, input: "previous page" });

    const after = t.load();
    after.post({ _tag: "ready" });
    expect(t.reads[0]!.signal.aborted).toBe(true);
    const fresh = after.request("feature.read", { operation, input: "reloaded page" });
    expect(t.reads.map(({ input }) => input)).toEqual(["previous page", "reloaded page"]);
    t.reads[0]!.settle({ ok: true, value: "previous page" });
    await flush();
    t.reads[1]!.settle({ ok: true, value: "reloaded page" });
    expect(await fresh).toEqual({ ok: true, value: "reloaded page" });
  });

  it("never lets an earlier load's handler that ignores its abort answer or clear the same id", async () => {
    const t = harness();
    const before = t.load();
    before.post({ _tag: "ready" });
    void before.request("feature.read", { operation, input: "previous page" });
    const after = t.load();
    after.post({ _tag: "ready" });
    const fresh = after.request("feature.read", { operation, input: "reloaded page" });
    let answered = false;
    void fresh.then(() => (answered = true));

    // The handler ignores its abort and answers anyway, as a plain promise would.
    t.reads[0]!.settle({ ok: true, value: "previous page" });
    await flush();
    expect(answered).toBe(false);
    expect(t.sent.filter((message) => message._tag === "response")).toEqual([]);
    // The reloaded page's request is still open under its id, so a duplicate is still refused.
    t.host.receive(
      JSON.stringify({
        _tag: "request",
        id: 0,
        method: "feature.read",
        params: { operation, input: "duplicate" },
      }),
    );
    expect(t.reads).toHaveLength(2);

    t.reads[1]!.settle({ ok: true, value: "reloaded page" });
    expect(await fresh).toEqual({ ok: true, value: "reloaded page" });
    expect(t.reads[1]!.signal.aborted).toBe(false);
  });

  it("cancels the page's work when the view detaches it, and serves the next page load", async () => {
    const t = harness();
    const gone = t.load();
    gone.post({ _tag: "ready" });
    let settled = false;
    void gone.request("feature.read", { operation, input: "gone" }).then(() => (settled = true));
    t.host.detach();
    expect(t.reads[0]!.signal.aborted).toBe(true);
    t.reads[0]!.settle({ ok: true, value: "gone" });
    await flush();
    expect(settled).toBe(false);
    expect(t.sent.filter((message) => message._tag === "response")).toEqual([]);

    const next = t.load();
    const mounts: string[] = [];
    next.onMount((message) => mounts.push(message.mount.surface));
    next.post({ _tag: "ready" });
    expect(mounts).toEqual(["pull-request.code-view"]);
    const served = next.request("feature.read", { operation, input: "next" });
    t.reads[1]!.settle({ ok: true, value: "next" });
    expect(await served).toEqual({ ok: true, value: "next" });

    t.host.dispose();
    expect(() => t.host.detach()).not.toThrow();
  });

  it("mounts a page that loads or reloads after the rows changed with the current rows", () => {
    const t = harness(linkedItems);
    t.host.update(rows("first", "second"));
    const page = t.load();
    const mounted: unknown[] = [];
    page.onMount((message) => mounted.push(message.mount.surface === "view" && message.mount.data));
    page.post({ _tag: "ready" });
    expect(mounted).toEqual([rows("first", "second")]);

    t.host.update(rows("third"));
    const reloaded = t.load();
    reloaded.onMount((message) =>
      mounted.push(message.mount.surface === "view" && message.mount.data),
    );
    reloaded.post({ _tag: "ready" });
    expect(mounted.at(-1)).toEqual(rows("third"));
  });
  it("drops a composer edit's late answer once the command page reloads, and answers the new page", async () => {
    const command: CommandMount = {
      surface: "command",
      contributionId: "example/plugin/tidy",
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
      composer: {
        draftKey: "draft",
        revision: 1,
        text: "",
        attachmentCount: 0,
        canEdit: true,
        canSubmit: true,
        disabledReason: null,
        isRunning: false,
        interactionMode: "default",
        planModeAvailable: false,
        modelSelection: null,
        availableModels: [],
      },
      thread: null,
      admitted: [{ pluginId: "example/plugin", releaseId: "1" }],
    };
    const edits: Array<(applied: boolean) => void> = [];
    const sent: PluginRuntimeInbound[] = [];
    const host = createPluginRuntimeHost({
      mount: command,
      theme: "light",
      locale: "en",
      handlers: () => ({}),
      send: (message) => sent.push(message),
      onState: () => {},
      composer: () => ({
        "composer.appendText": () => new Promise<boolean>((resolve) => edits.push(resolve)),
        "composer.replaceText": () => true,
        "composer.requestSubmit": () => true,
        "composer.requestInteractionMode": () => true,
        "composer.requestModelSelection": () => true,
        "composer.requestCompact": () => true,
        "composer.startTurn": () => true,
        "composer.select": () => true,
        "composer.removeAttachment": () => true,
        "composer.interrupt": () => true,
        "composer.openModelPicker": () => true,
        "composer.runContextAction": () => true,
      }),
    });
    const append = (text: string) =>
      host.receive(
        JSON.stringify({
          _tag: "request",
          id: 0,
          method: "composer.appendText",
          params: { text },
        }),
      );
    host.receive(JSON.stringify({ _tag: "ready" }));
    append("from the first load");
    host.receive(JSON.stringify({ _tag: "ready" }));
    append("from the reloaded page");
    expect(edits).toHaveLength(2);
    edits[0]!(true);
    await flush();
    expect(sent.filter((message) => message._tag === "response")).toEqual([]);
    edits[1]!(false);
    await flush();
    expect(sent.filter((message) => message._tag === "response")).toEqual([
      { _tag: "response", id: 0, result: { ok: false, code: "refused" } },
    ]);
  });
});

// The phone, the server that serves the runtime page and the page ship separately. Each page load
// must mount or fail within the deadline, whatever an older or newer side says in between.
describe("embedded plugin runtime across versions", () => {
  beforeEach(() => {
    rs.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    rs.useRealTimers();
  });

  const incompatible = { status: "failed", reason: "incompatible" } as const;
  const loading = { status: "loading" } as const;

  it("fails a page load that never speaks, as an older server's app page", () => {
    const t = harness();
    t.load();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS - 1);
    expect(t.states).toEqual([]);
    rs.advanceTimersByTime(1);
    expect(t.states).toEqual([incompatible]);
    t.host.dispose();
  });

  it("fails a page that says ready and then ignores its mount, as an older page", () => {
    const t = harness();
    // An older page never subscribes to the mount, so it neither mounts nor fails.
    t.host.receive(JSON.stringify({ _tag: "ready" }));
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states).toEqual([loading, incompatible]);
    t.host.dispose();
  });

  it("does not extend the deadline for sizes, requests or repeated ready", async () => {
    const t = harness();
    const page = t.load();
    page.post({ _tag: "ready" });
    for (let step = 0; step < 3; step++) {
      rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS / 4);
      page.post({ _tag: "size", height: 100 + step });
      page.post({ _tag: "ready" });
    }
    const pending = page.request("feature.read", { operation, input: "held" });
    expect(t.reads[0]!.signal.aborted).toBe(false);
    expect(t.states.filter(({ status }) => status === "failed")).toEqual([]);
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS / 4);
    expect(t.states.at(-1)).toEqual(incompatible);
    expect(t.sizes).toEqual([100, 101, 102]);
    // The failed load's work is cancelled, and its handler's late answer reaches nobody.
    expect(t.reads.every((read) => read.signal.aborted)).toBe(true);
    t.reads[0]!.settle({ ok: true, value: "held" });
    let settled = false;
    void pending.then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    t.host.dispose();
  });

  it("ignores everything a timed-out load posts later", async () => {
    const t = harness();
    const page = t.load();
    page.post({ _tag: "ready" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    const sent = t.sent.length;
    page.post({ _tag: "mounted" });
    page.post({ _tag: "failed", reason: "load-failed" });
    page.post({ _tag: "size", height: 300 });
    page.post({ _tag: "ready" });
    void page.request("feature.read", { operation, input: "late" });
    await flush();
    expect(t.states).toEqual([loading, incompatible]);
    expect(t.sizes).toEqual([]);
    expect(t.reads).toEqual([]);
    expect(t.sent.length).toBe(sent);
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    expect(t.states).toEqual([loading, incompatible]);
    t.host.dispose();
  });

  it("keeps a load that mounted or failed in time, however long it then runs", async () => {
    const mounted = harness();
    const page = mounted.load();
    page.post({ _tag: "ready" });
    page.post({ _tag: "mounted" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 3);
    const served = page.request("feature.read", { operation, input: "later" });
    mounted.reads[0]!.settle({ ok: true, value: "later" });
    expect(await served).toEqual({ ok: true, value: "later" });
    expect(mounted.states).toEqual([loading, { status: "mounted" }]);

    const failed = harness();
    failed.load().post({ _tag: "failed", reason: "load-failed" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    expect(failed.states).toEqual([{ status: "failed", reason: "load-failed" }]);
    mounted.host.dispose();
    failed.host.dispose();
  });

  it("holds a page that reloads itself after mounting to a new deadline", () => {
    const t = harness();
    const page = t.load();
    page.post({ _tag: "ready" });
    page.post({ _tag: "mounted" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    page.post({ _tag: "ready" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states).toEqual([loading, { status: "mounted" }, loading, incompatible]);
    t.host.dispose();
  });

  it("never times out a view that is offline, however long, and bounds the load once it reconnects", () => {
    const t = harness();
    // Made with no connection: no web view, so nothing loads and nothing times out.
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 3);
    expect(t.states).toEqual([]);
    const page = t.load();
    page.post({ _tag: "ready" });
    page.post({ _tag: "mounted" });
    // The connection drops for longer than the deadline, then comes back.
    t.host.detach();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 3);
    expect(t.states).toEqual([loading, { status: "mounted" }]);
    // A reconnected load that never mounts is still bounded.
    t.host.detach();
    t.load();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states.at(-1)).toEqual(incompatible);
    t.host.dispose();
  });

  it("treats a web view load that starts after the page mounted as a new page", async () => {
    const t = harness();
    const first = t.load();
    first.post({ _tag: "ready" });
    first.post({ _tag: "mounted" });
    void first.request("feature.read", { operation, input: "first page" });
    // A new document starts, as after a changed address or a reattached Nitro view.
    const second = t.load();
    expect(t.reads[0]!.signal.aborted).toBe(true);
    t.reads[0]!.settle({ ok: true, value: "first page" });
    await flush();
    expect(t.sent.filter((message) => message._tag === "response")).toEqual([]);
    // Bounded from its start: a new page that never mounts fails, one that mounts stays.
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states.at(-1)).toEqual(incompatible);
    t.host.detach();
    const third = t.load();
    third.post({ _tag: "ready" });
    third.post({ _tag: "mounted" });
    const fresh = third.request("feature.read", { operation, input: "third page" });
    t.reads[1]!.settle({ ok: true, value: "third page" });
    expect(await fresh).toEqual({ ok: true, value: "third page" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    expect(t.states.at(-1)).toEqual({ status: "mounted" });
    void second;
    t.host.dispose();
  });

  it("starts a bounded load on each detach, and a timed-out view recovers on the next one", () => {
    const t = harness();
    t.load().post({ _tag: "ready" });
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states.at(-1)).toEqual(incompatible);

    t.host.detach();
    const next = t.load();
    next.post({ _tag: "ready" });
    next.post({ _tag: "mounted" });
    expect(t.states.at(-1)).toEqual({ status: "mounted" });

    t.host.detach();
    t.load();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states.at(-1)).toEqual(incompatible);
    t.host.dispose();
  });

  it("keeps the reason of a failure the web view saw past the deadline, and cancels the load's work", async () => {
    const t = harness();
    const page = t.load();
    page.post({ _tag: "ready" });
    void page.request("feature.read", { operation, input: "held" });
    t.host.fail("crashed");
    expect(t.reads[0]!.signal.aborted).toBe(true);
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    expect(t.states).toEqual([loading, { status: "failed", reason: "crashed" }]);

    // After a timeout the load has already failed; a later web view error changes nothing.
    const late = harness();
    late.load();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    late.host.fail("load-failed");
    expect(late.states).toEqual([incompatible]);

    // The next load after a reported failure is bounded again.
    t.host.detach();
    t.load();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS);
    expect(t.states.at(-1)).toEqual(incompatible);
    t.host.dispose();
    late.host.dispose();
  });

  it("reports nothing once the view has left", () => {
    const t = harness();
    t.load().post({ _tag: "ready" });
    t.host.dispose();
    rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2);
    expect(t.states).toEqual([loading]);
  });

  it("fails a mount the page cannot read, from a client of another version", () => {
    const t = harness();
    const page = t.load();
    const mounts: unknown[] = [];
    page.onMount((message) => mounts.push(message));
    page.receive(JSON.stringify({ _tag: "future", data: 1 }));
    page.receive("not json");
    expect(t.states).toEqual([]);
    const newer = { ...codeView, props: { ...codeView.props, futureProp: true } };
    page.receive(JSON.stringify({ _tag: "mount", mount: newer, theme: "light", locale: "en" }));
    expect(mounts).toEqual([]);
    expect(t.states).toEqual([{ status: "failed", reason: "incompatible" }]);
    t.host.dispose();
  });
});
