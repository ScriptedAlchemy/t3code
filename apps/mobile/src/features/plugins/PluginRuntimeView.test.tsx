/* oxlint-disable t3code/no-mock-soup-in-tests -- The view imports native views and the app's connection state. The plugin runtime host and bridge under it are real. */
import {
  PLUGIN_RUNTIME_READY_DEADLINE_MS,
  type PluginRuntimeHandlers,
} from "@t3tools/client-runtime/pluginRuntime/host";
import type {
  LinkedItemsViewData,
  PluginRuntimeInbound,
  PullRequestCodeViewMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { startsNewPluginRuntimePage } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { act, type ReactNode, type Ref, useEffect, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, rs } from "@rstest/core";

// Lifecycle regressions for the embedded plugin runtime view: mount, unmount, cancellation,
// reload, disconnect and late answers, driven through the WebView's bridge callbacks.

interface WebViewProps {
  readonly ref?: Ref<{ injectJavaScript: (script: string) => void; reload: () => void }>;
  readonly onMessage: (event: { nativeEvent: { data: string } }) => void;
  readonly source: { readonly uri: string };
  readonly onLoadStart: (event: {
    nativeEvent: { url: string; navigationType?: "click" | "backforward" | "reload" | "other" };
  }) => void;
  readonly onError: () => void;
  readonly onContentProcessDidTerminate: () => void;
  readonly onRenderProcessGone: () => void;
  readonly incognito?: boolean;
  readonly cacheEnabled?: boolean;
  readonly sharedCookiesEnabled?: boolean;
}

const native = rs.hoisted(() => ({
  props: null as WebViewProps | null,
  injected: [] as string[],
  reloads: 0,
  /** Web views created so far: a second one is a page the reader lost their place in. */
  webViews: 0,
  connection: { current: null as null | { httpBaseUrl: string } },
  layout: { bar: 0, bottom: 0, keyboard: 0, os: "ios" as "ios" | "android" },
  frames: [] as Array<Record<string, unknown> | undefined>,
  theme: "dark" as "light" | "dark",
}));

rs.mock("react-native", () => {
  const Slot = (props: {
    readonly children?: ReactNode;
    readonly style?: Record<string, unknown>;
  }) => {
    native.frames.push(props.style);
    return <div>{props.children}</div>;
  };
  return {
    View: Slot,
    Platform: {
      get OS() {
        return native.layout.os;
      },
    },
  };
});
rs.mock("react-native-webview", () => ({
  WebView: (props: WebViewProps) => {
    native.props = props;
    useImperativeHandle(props.ref, () => ({
      injectJavaScript: (script: string) => void native.injected.push(script),
      reload: () => void (native.reloads += 1),
    }));
    useEffect(() => void (native.webViews += 1), []);
    return null;
  },
}));
rs.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: (select: (keyboard: { height: number }) => number) =>
    select({ height: native.layout.keyboard }),
}));
rs.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: native.layout.bottom, left: 0 }),
}));
rs.mock("../../components/ui/useBarInset", () => ({
  useBarOverlap: () => native.layout.bar,
  useContentBottomInset: () => native.layout.bottom,
}));
rs.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
rs.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
rs.mock("../../components/ui/Button", () => ({
  Button: (props: { readonly label: string; readonly onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
rs.mock("../../state/session", () => ({
  usePreparedConnection: () =>
    native.connection.current === null ? Option.none() : Option.some(native.connection.current),
}));
rs.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: native.theme }),
}));

import { PluginRuntimeView } from "./PluginRuntimeView";

const environmentId = EnvironmentId.make("env");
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

type Read = { readonly input: unknown; readonly signal: AbortSignal; settle(v: unknown): void };

function handlers(reads: Read[], label = "first"): PluginRuntimeHandlers {
  return {
    "feature.read": ({ input }, signal) =>
      new Promise((settle) => reads.push({ input: `${label}:${String(input)}`, signal, settle })),
    "pullRequest.readRevisionFile": async () => ({ status: "unavailable" }),
    "pullRequest.revealLocation": async () => ({ status: "accepted" }),
    "projectCode.query": async () => ({ ok: false, code: "forbidden" }),
  };
}

/** Messages the view delivered into the page, decoded from the scripts it injected. */
const delivered = (): PluginRuntimeInbound[] =>
  native.injected.map((script) =>
    JSON.parse(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!)),
  );

const post = (message: unknown) =>
  act(() => native.props!.onMessage({ nativeEvent: { data: JSON.stringify(message) } }));
const request = (id: number, input: unknown) =>
  post({ _tag: "request", id, method: "feature.read", params: { operation, input } });
const flush = () => act(async () => {});
/** The web view starts a top-level load of the runtime page, or of `hash` within it. */
const loadStart = (
  hash = "",
  navigationType: "click" | "backforward" | "reload" | "other" = "other",
) =>
  act(() =>
    native.props!.onLoadStart({
      nativeEvent: { url: native.props!.source.uri + hash, navigationType },
    }),
  );

function setup() {
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.props = null;
  native.injected = [];
  native.reloads = 0;
  native.webViews = 0;
  native.layout = { bar: 0, bottom: 0, keyboard: 0, os: "ios" };
  native.frames = [];
  native.theme = "dark";
  native.connection.current = { httpBaseUrl: "https://env.example/" };
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    rs.unstubAllGlobals();
  });
  return { root, container };
}

it("mounts the page on ready, then cancels and silences its work when the view unmounts", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers(reads)}
        label="Diagrams"
      />,
    ),
  );
  await post({ _tag: "ready" });
  expect(delivered()).toEqual([{ _tag: "mount", mount, theme: "dark", locale: "en" }]);
  await request(0, "held");
  expect(reads.map(({ input }) => input)).toEqual(["first:held"]);

  const stale = native.props!;
  act(() => root.render(null));
  expect(reads[0]!.signal.aborted).toBe(true);
  reads[0]!.settle({ ok: true, value: "late" });
  await flush();
  act(() => stale.onMessage({ nativeEvent: { data: JSON.stringify({ _tag: "ready" }) } }));
  expect(delivered()).toHaveLength(1);
});

it("answers with the newest handlers and cancels a request the page aborts", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  const render = (label: string) =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads, label)}
          label="Diagrams"
        />,
      ),
    );
  render("first");
  await request(0, "a");
  render("second");
  await request(1, "b");
  expect(reads.map(({ input }) => input)).toEqual(["first:a", "second:b"]);

  await post({ _tag: "cancel", id: 1 });
  expect(reads[1]!.signal.aborted).toBe(true);
  reads[1]!.settle({ ok: true, value: "ignored" });
  reads[0]!.settle({ ok: true, value: "a" });
  await flush();
  expect(delivered()).toEqual([
    { _tag: "response", id: 1, result: { ok: false, code: "cancelled" } },
    { _tag: "response", id: 0, result: { ok: true, value: "a" } },
  ]);
});

it("starts a fresh bridge for a new key and keeps the old page's late answer out of it", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  const render = (key: string) =>
    act(() =>
      root.render(
        <PluginRuntimeView
          key={key}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads, key)}
          label="Diagrams"
        />,
      ),
    );
  render("one");
  await post({ _tag: "ready" });
  await request(0, "old");
  render("two");
  expect(reads[0]!.signal.aborted).toBe(true);
  await post({ _tag: "ready" });
  await request(0, "new");
  reads[0]!.settle({ ok: true, value: "old" });
  reads[1]!.settle({ ok: true, value: "new" });
  await flush();
  expect(delivered().filter((message) => message._tag === "response")).toEqual([
    { _tag: "response", id: 0, result: { ok: true, value: "new" } },
  ]);
});

it("sends a mounted view only rows that changed", async () => {
  const { root } = setup();
  const view = (titles: string[]): LinkedItemsViewData => ({
    items: titles.map((title) => ({ id: title, title, kind: "issue" as const })),
  });
  const render = (data: LinkedItemsViewData) =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={{
            surface: "view",
            view: "thread.linked-items",
            scope: { environmentId: "env", projectId: "p", threadId: "t" },
            data: view(["a"]),
            admitted: [],
          }}
          handlers={handlers([])}
          label="Linked items"
          viewData={data}
        />,
      ),
    );
  render(view(["a"]));
  await post({ _tag: "ready" });
  native.injected = [];
  render(view(["a"]));
  expect(delivered()).toEqual([]);
  render(view(["a", "b"]));
  expect(delivered()).toEqual([{ _tag: "update", data: view(["a", "b"]) }]);
});

it("stops arranging the native rows once the strip is removed, as when its last row is unlinked", async () => {
  const { root } = setup();
  const arrangements: unknown[] = [];
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={{
          surface: "view",
          view: "thread.linked-items",
          scope: { environmentId: "env", projectId: "p", threadId: "t" },
          data: { items: [{ id: "a", title: "a", kind: "issue" }] },
          admitted: [],
        }}
        handlers={handlers([])}
        label="Linked items"
        fitContent
        onArrangement={(arrangement) => arrangements.push(arrangement)}
      />,
    ),
  );
  await post({ _tag: "ready" });
  const hideA = { hiddenIds: ["a"], revision: "query" };
  await post({ _tag: "arrangement", arrangement: hideA });
  expect(arrangements).toEqual([hideA]);
  act(() => root.render(<></>));
  expect(arrangements).toEqual([hideA, null]);
});

it("reloads a page iOS ended, and drops a lost Android strip so the native rows show", async () => {
  const { root, container } = setup();
  const arrangements: unknown[] = [];
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers([])}
        label="Strip"
        fitContent
        onArrangement={(arrangement) => arrangements.push(arrangement)}
      />,
    ),
  );
  act(() => native.props!.onContentProcessDidTerminate());
  expect(native.reloads).toBe(1);
  await post({ _tag: "arrangement", arrangement: null });
  expect(arrangements).toEqual([]);
  act(() => native.props!.onRenderProcessGone());
  expect(arrangements).toEqual([null]);
  expect(container.innerHTML).toBe("");
});

it("asks to connect while the environment is unreachable", () => {
  const { root, container } = setup();
  native.connection.current = null;
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers([])}
        label="Diagrams"
      />,
    ),
  );
  expect(native.props).toBeNull();
  expect(container.textContent).toBe("Connect to this environment to open Diagrams.");
});

it("cancels the previous page's work when iOS reloads the page", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers(reads)}
        label="Diagrams"
      />,
    ),
  );
  await post({ _tag: "ready" });
  await request(0, "before reload");
  act(() => native.props!.onContentProcessDidTerminate());
  expect(native.reloads).toBe(1);
  // Cancelled as the reload starts, before the new page posts `ready`.
  expect(reads[0]!.signal.aborted).toBe(true);
  await post({ _tag: "ready" });
  await request(0, "after reload");
  reads[0]!.settle({ ok: true, value: "before reload" });
  await flush();
  expect(delivered().filter((message) => message._tag === "response")).toEqual([]);
  reads[1]!.settle({ ok: true, value: "after reload" });
  await flush();
  expect(delivered().filter((message) => message._tag === "response")).toEqual([
    { _tag: "response", id: 0, result: { ok: true, value: "after reload" } },
  ]);
});

it("cancels a page's work when its environment disconnects, and serves the page that reconnects", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads)}
          label="Diagrams"
        />,
      ),
    );
  render();
  await post({ _tag: "ready" });
  await request(0, "before disconnect");
  native.connection.current = null;
  render();
  expect(reads[0]!.signal.aborted).toBe(true);

  native.connection.current = { httpBaseUrl: "https://env.example/" };
  render();
  await post({ _tag: "ready" });
  await request(0, "after reconnect");
  expect(reads.map(({ input }) => input)).toEqual([
    "first:before disconnect",
    "first:after reconnect",
  ]);
});

it("cancels a page's work when it fails to load or its renderer is lost", async () => {
  for (const lose of ["onError", "onRenderProcessGone"] as const) {
    const { root } = setup();
    const reads: Read[] = [];
    act(() =>
      root.render(
        <PluginRuntimeView
          key={lose}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads)}
          label="Diagrams"
        />,
      ),
    );
    await post({ _tag: "ready" });
    await request(0, lose);
    act(() => native.props![lose]());
    expect(reads[0]!.signal.aborted).toBe(true);
    reads[0]!.settle({ ok: true, value: "late" });
    await flush();
    expect(delivered().filter((message) => message._tag === "response")).toEqual([]);
  }
});

it.each([
  [
    "iOS compact",
    { bar: 103, bottom: 34, keyboard: 0, os: "ios" },
    { paddingTop: 103, paddingBottom: 34 },
  ],
  [
    "iOS with the keyboard up",
    { bar: 103, bottom: 34, keyboard: 336, os: "ios" },
    { paddingTop: 103, paddingBottom: 336 },
  ],
  [
    "Android with the navigation bar",
    { bar: 56, bottom: 48, keyboard: 0, os: "android" },
    { paddingTop: 56, paddingBottom: 48 },
  ],
  [
    "Android with the keyboard up",
    { bar: 56, bottom: 48, keyboard: 290, os: "android" },
    { paddingTop: 56, paddingBottom: 290 },
  ],
] as const)("pads a full page clear of the bar and bottom edge (%s)", (_, layout, frame) => {
  const { root } = setup();
  native.layout = { ...layout };
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers([])}
        label="Page"
      />,
    ),
  );
  expect(native.frames.at(-2)).toEqual(frame);
});

it("sizes a strip to its page and never pads it, so a nested strip gets no second inset", async () => {
  const { root } = setup();
  native.layout = { bar: 103, bottom: 34, keyboard: 336, os: "ios" };
  const render = () =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers([])}
        label="Strip"
        fitContent
      />,
    );
  act(render);
  expect(native.frames.at(-1)).toEqual({ height: 0 });
  await post({ _tag: "size", height: 148 });
  expect(native.frames.at(-1)).toEqual({ height: 148 });
  expect(native.frames.some((style) => style !== undefined && "paddingTop" in style)).toBe(false);
});

it.each([
  [500, "Probe couldn't load. Check that the plugin is running and try again."],
  [404, "Probe needs a newer version of T3 Code on this environment to open on this device."],
] as const)("explains an HTTP %s for the runtime page and offers a retry", (statusCode, text) => {
  const { root, container } = setup();
  let retries = 0;
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers([])}
        label="Probe"
        onRetry={() => retries++}
      />,
    ),
  );
  act(() =>
    (native.props as unknown as { onHttpError: (e: object) => void }).onHttpError({
      nativeEvent: { statusCode },
    }),
  );
  expect(container.textContent).toBe(`${text}Try again`);
  act(() => container.querySelector("button")!.click());
  expect(retries).toBe(1);
});

it("restyles the mounted page when the app's appearance changes, without remounting it or dropping its work", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads)}
          label="Diagrams"
        />,
      ),
    );
  render();
  await post({ _tag: "ready" });
  await request(0, "held");
  native.theme = "light";
  render();
  native.theme = "dark";
  render();
  expect(
    delivered().map((message) => (message._tag === "theme" ? message.theme : message._tag)),
  ).toEqual(["mount", "light", "dark"]);
  expect(native.reloads).toBe(0);
  expect(reads[0]!.signal.aborted).toBe(false);
  reads[0]!.settle({ ok: true, value: "kept" });
  await flush();
  expect(delivered().at(-1)).toEqual({
    _tag: "response",
    id: 0,
    result: { ok: true, value: "kept" },
  });
});

it("loads a page again after the environment comes back, however long it was away while the page was still loading", async () => {
  rs.useFakeTimers({ now: 0 });
  onTestFinished(() => void rs.useRealTimers());
  const { root, container } = setup();
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers([])}
          label="Diagrams"
        />,
      ),
    );
  render();
  loadStart();
  await post({ _tag: "ready" });

  native.connection.current = null;
  render();
  act(() => rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 3));
  native.props = null;
  native.connection.current = { httpBaseUrl: "https://env.example/" };
  render();
  expect(native.props).not.toBeNull();
  expect(container.textContent).not.toContain("couldn't load");
  expect(container.textContent).not.toContain("needs a newer version");
  native.injected = [];
  loadStart();
  await post({ _tag: "ready" });
  expect(delivered().map(({ _tag }) => _tag)).toEqual(["mount"]);
});

// regression: every reconnect replaced the page with a message, so the reader lost their selection
it("keeps a mounted page through a disconnect: its calls end, and the same page serves the environment when it is back", async () => {
  rs.useFakeTimers({ now: 0 });
  onTestFinished(() => void rs.useRealTimers());
  const { root, container } = setup();
  const reads: Read[] = [];
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads)}
          label="Diagrams"
        />,
      ),
    );
  render();
  loadStart();
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
  await request(0, "before disconnect");

  native.connection.current = null;
  render();
  expect(reads[0]!.signal.aborted).toBe(true);
  reads[0]!.settle({ ok: true, value: "late" });
  await flush();
  expect(container.textContent).not.toContain("Connect to this environment");
  // Away for longer than a load may take: a page that already mounted is not timed out.
  act(() => rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 3));
  expect(container.textContent).toBe("");

  native.connection.current = { httpBaseUrl: "https://env.example/" };
  render();
  await request(1, "after reconnect");
  reads[1]!.settle({ ok: true, value: "after reconnect" });
  await flush();
  expect(native.webViews).toBe(1);
  expect(native.reloads).toBe(0);
  expect(delivered().filter(({ _tag }) => _tag === "mount")).toHaveLength(1);
  expect(delivered().filter((message) => message._tag === "response")).toEqual([
    { _tag: "response", id: 0, result: { ok: false, code: "cancelled" } },
    { _tag: "response", id: 1, result: { ok: true, value: "after reconnect" } },
  ]);
});

it("lets go of a kept page that fails while its environment is away, and loads it again on reconnect", async () => {
  const { root, container } = setup();
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers([])}
          label="Diagrams"
        />,
      ),
    );
  render();
  loadStart();
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
  native.connection.current = null;
  render();
  // iOS ended the page's process and its reload cannot reach the server.
  act(() => native.props!.onContentProcessDidTerminate());
  act(() => native.props!.onError());
  expect(container.textContent).toBe("Connect to this environment to open Diagrams.");

  native.connection.current = { httpBaseUrl: "https://env.example/" };
  render();
  expect(container.textContent).toBe("");
  expect(native.webViews).toBe(2);
  native.injected = [];
  loadStart();
  await post({ _tag: "ready" });
  expect(delivered().map(({ _tag }) => _tag)).toEqual(["mount"]);
});

it("leaves a strip out while its environment is away, so the native view shows as it is", async () => {
  const { root, container } = setup();
  const failures: number[] = [];
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers([])}
          label="Strip"
          fitContent
          onFailed={() => failures.push(1)}
        />,
      ),
    );
  render();
  loadStart();
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
  native.connection.current = null;
  render();
  expect(container.innerHTML).toBe("");
  expect(failures).toHaveLength(1);
});

// regression: a grant or another page of files re-keyed the view, which reloaded the page
it("sends a mounted code view more files and a new grant as data, on the page it already has", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  const render = (review: PullRequestCodeViewMount) =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={review}
          codeView={review}
          handlers={handlers(reads)}
          label="Diagrams"
        />,
      ),
    );
  render(mount);
  await post({ _tag: "ready" });
  await request(0, "held");
  native.injected = [];
  render(mount);
  expect(delivered()).toEqual([]);

  const more: PullRequestCodeViewMount = {
    ...mount,
    props: {
      ...mount.props,
      title: "Fix the cache",
      files: [{ path: "src/a.ts", additions: 1, deletions: 0, unresolvedThreads: 0 }],
      hasMoreFiles: true,
    },
    canQueryProjectCode: true,
  };
  render(more);
  const { surface: _surface, contributionId: _contributionId, ...data } = more;
  expect(delivered()).toEqual([{ _tag: "codeView", ...data }]);
  expect(native.webViews).toBe(1);
  expect(reads[0]!.signal.aborted).toBe(false);
});

it("keeps a mounted page and its work when iOS reports a jump within it, and cancels on a real reload", async () => {
  rs.useFakeTimers({ now: 0 });
  onTestFinished(() => void rs.useRealTimers());
  const { root, container } = setup();
  const reads: Read[] = [];
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers(reads)}
        label="Diagrams"
      />,
    ),
  );
  loadStart();
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
  await request(0, "held");
  // An anchor in the page: iOS reports a top-level load start for the same document.
  loadStart("#section", "click");
  loadStart("", "backforward");
  expect(reads[0]!.signal.aborted).toBe(false);
  // No new load is waiting, so the deadline never fails the page.
  act(() => rs.advanceTimersByTime(PLUGIN_RUNTIME_READY_DEADLINE_MS * 2));
  expect(container.textContent).not.toContain("needs a newer version");
  native.injected = [];
  reads[0]!.settle({ ok: true, value: "held" });
  await flush();
  expect(delivered()).toEqual([{ _tag: "response", id: 0, result: { ok: true, value: "held" } }]);

  // A reload of the same address is a new page: its earlier work ends unanswered.
  await request(1, "before reload");
  loadStart("#section", "reload");
  expect(reads[1]!.signal.aborted).toBe(true);
  reads[1]!.settle({ ok: true, value: "late" });
  await flush();
  expect(delivered().filter((message) => message._tag === "response")).toHaveLength(1);
});

it("starts a new page for every load the client knows is a document load, as on Android", () => {
  const page = "https://env.example/plugin-runtime.html";
  // Android reports only document loads, so its view passes every start as one.
  expect(startsNewPluginRuntimePage(`${page}#a`, `${page}#a`, true)).toBe(true);
  expect(startsNewPluginRuntimePage(null, page, false)).toBe(true);
  expect(startsNewPluginRuntimePage(page, page, false)).toBe(true);
  expect(
    startsNewPluginRuntimePage(page, "https://other.example/plugin-runtime.html#a", false),
  ).toBe(true);
  // Only an iOS start within the same document keeps the page.
  expect(startsNewPluginRuntimePage(page, `${page}#a`, false)).toBe(false);
  expect(startsNewPluginRuntimePage(`${page}#a`, page, false)).toBe(false);
});

it("mounts a page that loads after the rows changed with the current rows", async () => {
  const { root } = setup();
  const view = (titles: string[]): LinkedItemsViewData => ({
    items: titles.map((title) => ({ id: title, title, kind: "issue" as const })),
  });
  const render = (data: LinkedItemsViewData) =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={{
            surface: "view",
            view: "thread.linked-items",
            scope: { environmentId: "env", projectId: "p", threadId: "t" },
            data: view(["a"]),
            admitted: [],
          }}
          handlers={handlers([])}
          label="Linked items"
          viewData={data}
        />,
      ),
    );
  render(view(["a"]));
  // The thread's links change while the page is still loading.
  render(view(["a", "b"]));
  native.injected = [];
  await post({ _tag: "ready" });
  const [mounted] = delivered();
  expect(mounted).toMatchObject({ _tag: "mount", mount: { data: view(["a", "b"]) } });
});

it("ends a code view's calls when its connection changes, and keeps the page and its later calls", async () => {
  const { root } = setup();
  const reads: Read[] = [];
  const render = () =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={mount}
          handlers={handlers(reads)}
          label="Diagrams"
        />,
      ),
    );
  render();
  await post({ _tag: "ready" });
  await post({ _tag: "mounted" });
  await request(0, "old connection");
  native.connection.current = { httpBaseUrl: "https://env.example/" };
  render();
  expect(reads[0]!.signal.aborted).toBe(true);
  reads[0]!.settle({ ok: true, value: "late" });
  await request(1, "new connection");
  reads[1]!.settle({ ok: true, value: "new connection" });
  await flush();
  expect(delivered().filter(({ _tag }) => _tag === "mount")).toHaveLength(1);
  expect(delivered().filter((message) => message._tag === "response")).toEqual([
    { _tag: "response", id: 0, result: { ok: false, code: "cancelled" } },
    { _tag: "response", id: 1, result: { ok: true, value: "new connection" } },
  ]);
});

// A phone newer than its server: the page refuses the mount's newer fields.
it("opens a code view on an older server's page, and loads it again when its files change", async () => {
  const { root, container } = setup();
  const current: PullRequestCodeViewMount = {
    ...mount,
    props: { ...mount.props, title: "Fix the cache", description: "Why." },
    featureContext: null,
  };
  const render = (review: PullRequestCodeViewMount) =>
    act(() =>
      root.render(
        <PluginRuntimeView
          environmentId={environmentId}
          mount={review}
          codeView={review}
          handlers={handlers([])}
          label="Diagrams"
        />,
      ),
    );
  render(current);
  loadStart();
  await post({ _tag: "ready" });
  await post({ _tag: "failed", reason: "incompatible" });
  const older = { ...mount, featureContext: null };
  expect(
    delivered().map((message) => (message._tag === "mount" ? message.mount : message)),
  ).toEqual([current, older]);
  await post({ _tag: "mounted" });
  expect(container.textContent).toBe("");
  expect(native.webViews).toBe(1);

  native.injected = [];
  const files = [{ path: "src/a.ts", additions: 1, deletions: 0, unresolvedThreads: 0 }];
  render({ ...current, props: { ...current.props, files } });
  expect(native.webViews).toBe(2);
  expect(delivered()).toEqual([]);
  loadStart();
  await post({ _tag: "ready" });
  expect(delivered()).toEqual([
    {
      _tag: "mount",
      mount: { ...older, props: { ...older.props, files } },
      theme: "dark",
      locale: "en",
    },
  ]);
});

// regression: each view had a private store, so it downloaded the page's assets and plugin files again
it("keeps a page's downloads between views, and still hands it none of the app's cookies", () => {
  const { root } = setup();
  act(() =>
    root.render(
      <PluginRuntimeView
        environmentId={environmentId}
        mount={mount}
        handlers={handlers([])}
        label="Diagrams"
      />,
    ),
  );
  // A private store, or a view told not to cache, fetches every asset on every load.
  expect(native.props!.incognito ?? false).toBe(false);
  expect(native.props!.cacheEnabled ?? true).toBe(true);
  expect(native.props!.sharedCookiesEnabled).toBe(false);
});
