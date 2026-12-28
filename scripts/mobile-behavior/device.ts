// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect -- drives agent-device and the Hermes inspector; the probe types its own JSON.
/**
 * One simulator, driven two ways: T3's `agent-device` CLI for real touches and system actions,
 * and the dev-only behavior probe (`apps/mobile/src/features/development/behavior-probe.ts`)
 * through Metro's Hermes inspector for exact app state.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Socket from "effect/socket/Socket";

import { poolError } from "../mobile-e2e/device.ts";

const InspectorTargets = Schema.Array(
  Schema.Struct({
    appId: Schema.String,
    deviceName: Schema.optional(Schema.String),
    webSocketDebuggerUrl: Schema.String,
  }),
);

export class DeviceError extends Schema.TaggedError<DeviceError>()("DeviceError", {
  message: Schema.String,
  nativeCode: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

export const evaluateInspector = Effect.fn("device.evaluateInspector")(function* (
  socket: Socket.Socket,
  expression: string,
  awaitPromise = false,
) {
  const writer = yield* socket.writer;
  const reader = yield* socket.reader;
  const binding = awaitPromise ? `__t3BehaviorReply_${yield* Random.nextInt}` : null;
  const evaluationId = binding === null ? 1 : 2;
  if (binding !== null) {
    yield* Effect.addFinalizer(() =>
      writer
        .writeAll([
          JSON.stringify({ id: 3, method: "Runtime.removeBinding", params: { name: binding } }),
          JSON.stringify({
            id: 4,
            method: "Runtime.evaluate",
            params: { expression: `delete globalThis[${JSON.stringify(binding)}]` },
          }),
        ])
        .pipe(Effect.timeout("1 second"), Effect.ignore),
    );
  }
  yield* writer.write(
    JSON.stringify({
      id: 1,
      method: binding === null ? "Runtime.evaluate" : "Runtime.addBinding",
      params:
        binding === null
          ? { expression, returnByValue: true, awaitPromise: true }
          : { name: binding },
    }),
  );
  while (true) {
    for (const frame of yield* reader.pull) {
      const reply = JSON.parse(
        typeof frame === "string" ? frame : new TextDecoder().decode(frame),
      ) as {
        id?: number;
        method?: string;
        params?: { name?: string; payload?: string };
        error?: { message?: string };
        result?: { result?: { value?: unknown }; exceptionDetails?: unknown };
      };
      if (
        binding !== null &&
        reply.method === "Runtime.bindingCalled" &&
        reply.params?.name === binding &&
        reply.params.payload !== undefined
      ) {
        const result = JSON.parse(reply.params.payload) as
          | { ok: true; value?: unknown }
          | { ok: false; error: string };
        if (!result.ok)
          return yield* new DeviceError({ message: `${expression} threw ${result.error}` });
        return result.value;
      }
      if (reply.id !== 1 && reply.id !== evaluationId) continue;
      if (reply.error)
        return yield* new DeviceError({
          message: `Inspector: ${reply.error.message ?? JSON.stringify(reply.error)}`,
        });
      if (binding !== null && reply.id === 1) {
        // Hermes accepts awaitPromise but returns immediately. RN bindings report settlement.
        // Capture and remove our global before awaiting; the inspector scope owns the subscription.
        yield* writer.write(
          JSON.stringify({
            id: evaluationId,
            method: "Runtime.evaluate",
            params: {
              expression: `(() => {
                  const reply = globalThis[${JSON.stringify(binding)}];
                  delete globalThis[${JSON.stringify(binding)}];
                  void Promise.resolve().then(() => (${expression}))
                    .then(value => JSON.stringify({ ok: true, value }))
                    .then(reply, error => reply(JSON.stringify({ ok: false, error: String(error) })));
                })()`,
              returnByValue: true,
            },
          }),
        );
        continue;
      }
      if (reply.result?.exceptionDetails)
        return yield* new DeviceError({
          message: `${expression} threw ${JSON.stringify(reply.result.exceptionDetails).slice(0, 400)}`,
        });
      if (binding === null) return reply.result?.result?.value;
    }
  }
}, Effect.scoped);

export const APP_ID = "com.t3tools.t3code.dev";
export const SCHEME = "t3code-dev";

export interface ProbeState {
  readonly route: {
    readonly name: string | null;
    readonly params: Record<string, unknown>;
    readonly columns: boolean;
  } | null;
  readonly feed: FeedSample | null;
  readonly composer: {
    readonly key: string | null;
    readonly draft: string | null;
    readonly drafts: Record<string, string>;
    readonly editors: ReadonlyArray<{ readonly value: string; readonly expanded: boolean }>;
    readonly error: string | null;
    readonly keyboard: boolean;
  };
  readonly floatingStatus: string | null;
  readonly environments: ReadonlyArray<string>;
  /** The app's status for every thread it knows, by thread id. */
  readonly threads: Record<string, string>;
  readonly homeList: ReadonlyArray<{
    readonly type: string;
    readonly threadId?: string;
    readonly status?: string;
    readonly pinned?: boolean;
    readonly count?: number;
    readonly expanded?: boolean;
  }> | null;
}

export interface FeedSample {
  readonly at?: number;
  readonly threadId: string;
  readonly ready: boolean;
  readonly scroll?: number;
  readonly viewport?: number;
  readonly content?: number;
  readonly fromEnd?: number;
  readonly atEnd?: boolean;
  readonly following?: boolean | null;
  readonly count?: number;
  readonly rows?: Record<string, number>;
}

export interface Recording {
  readonly js: ReadonlyArray<number>;
  readonly ui: ReadonlyArray<number>;
  readonly feed: ReadonlyArray<FeedSample>;
}

export interface AxNode {
  readonly ref?: string;
  readonly index?: number;
  readonly parentIndex?: number;
  readonly pid?: number;
  readonly role?: string;
  readonly identifier?: string;
  readonly hittable?: boolean;
  readonly coveredBy?: { readonly kind?: string };
  readonly bundleId?: string;
  readonly visibleToUser?: boolean;
  /** Android status or navigation bar chrome drawn by System UI. */
  readonly systemBar?: string;
  readonly type?: string;
  readonly label?: string;
  readonly value?: string;
  readonly kind?: string;
  readonly editable?: boolean;
  readonly enabled?: boolean;
  readonly rect?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface DeviceOptions {
  /** `agent-device` executable and the target args `device_open` returned. */
  readonly agentDevice: string;
  readonly targetArgs: ReadonlyArray<string>;
  readonly metro: string;
  /** Simulator name as Metro's inspector lists it; empty for the only app on this run's Metro. */
  readonly deviceName: string;
}

export function makeDevice(
  options: DeviceOptions,
  execFile: (
    file: string,
    args: string[],
    options: { encoding: "utf8"; timeout: number; signal: AbortSignal },
    callback: (
      error: NodeChildProcess.ExecFileException | null,
      stdout: string,
      stderr: string,
    ) => void,
  ) => NodeChildProcess.ChildProcess = NodeChildProcess.execFile,
) {
  const runOnce = (args: ReadonlyArray<string>, timeoutMs = 90_000) =>
    Effect.tryPromise({
      // Keep the harness event loop free for fixture RPC heartbeats while XCTest runs.
      try: (signal) =>
        new Promise<string>((resolve, reject) => {
          const child = execFile(
            options.agentDevice,
            [...args, ...options.targetArgs],
            { encoding: "utf8", timeout: timeoutMs, signal },
            (error, stdout, stderr) =>
              error ? reject(Object.assign(error, { stdout, stderr })) : resolve(stdout),
          );
          child.stdin?.end();
        }),
      catch: (cause) => {
        // The thrown message starts with the full command line; the reason is in its output.
        const output = cause as NodeChildProcess.ExecFileException & {
          readonly stdout?: string;
          readonly stderr?: string;
        };
        const timedOut = output.killed && output.signal === "SIGTERM";
        const reason = `${output.stderr ?? ""}${output.stdout ?? ""}`.trim() || String(cause);
        const nativeCode = reason.match(/\b(TEXT_INPUT_[A-Z_]+)\b/)?.[1];
        return new DeviceError({
          message: `agent-device ${args.join(" ")} failed: ${reason.slice(-400)}${timedOut ? " ETIMEDOUT" : ""}`,
          ...(nativeCode === undefined ? {} : { nativeCode }),
        });
      },
    }).pipe(Effect.withSpan("device.agentDevice", { attributes: { command: args[0] } }));
  const run = (args: ReadonlyArray<string>, timeoutMs = 90_000) =>
    runOnce(args, timeoutMs).pipe(
      // A shared pool's workers drop off the gateway for seconds at a time.
      Effect.retry({
        times: 4,
        while: (error) => poolError(error.message),
        schedule: Schedule.spaced("5 seconds"),
      }),
    );

  const evaluate = Effect.fn("device.evaluate")(
    function* (expression: string, awaitPromise = false) {
      const targets = yield* HttpClient.get(`${options.metro}/json/list`).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(InspectorTargets)),
        Effect.provide(FetchHttpClient.layer),
        Effect.mapError(
          (cause) =>
            new DeviceError({ message: `Metro at ${options.metro} did not answer.`, cause }),
        ),
      );
      // Pool simulators carry generated names; a run's own Metro then serves only its device.
      const target = targets.findLast(
        (entry) =>
          entry.appId === APP_ID &&
          (!options.deviceName || entry.deviceName === options.deviceName),
      );
      if (!target)
        return yield* new DeviceError({
          message: `No app on ${options.deviceName} is attached to Metro.`,
        });
      // Expo drops inspector sockets whose Origin is not the URL Metro advertises.
      const socket = yield* Socket.makeWebSocket(target.webSocketDebuggerUrl, {
        headers: { origin: new URL(options.metro).origin },
        openTimeout: "10 seconds",
      });
      return yield* evaluateInspector(socket, expression, awaitPromise);
    },
    Effect.scoped,
    Effect.provide(NodeWS.layerWebSocketConstructor),
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () => Effect.fail(new DeviceError({ message: "The inspector did not answer." })),
    }),
    Effect.mapError((error) =>
      error._tag === "DeviceError"
        ? error
        : new DeviceError({ message: `Inspector: ${error.message}` }),
    ),
  );

  const state = evaluate("__t3Behavior.state()").pipe(
    Effect.flatMap((value) =>
      Effect.try({
        try: () => JSON.parse(String(value)) as ProbeState,
        catch: () =>
          new DeviceError({ message: "The mobile behavior probe did not return state." }),
      }),
    ),
  );

  /** Polls the probe until `predicate` holds; fails with the last state after `timeoutMs`. */
  const waitFor = Effect.fn("device.waitFor")(function* (
    description: string,
    predicate: (state: ProbeState) => boolean,
    timeoutMs = 15_000,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    let last: ProbeState | null = null;
    while ((yield* Clock.currentTimeMillis) < deadline) {
      last = yield* state.pipe(Effect.orElseSucceed(() => null));
      if (last && predicate(last)) return last;
      yield* Effect.sleep("250 millis");
    }
    return yield* new DeviceError({
      message: `Timed out waiting for ${description}. Last route: ${JSON.stringify(last?.route ?? null)}`,
    });
  });

  const nodes = run(["snapshot", "--json"]).pipe(
    Effect.map((out) => (JSON.parse(out) as { data: { nodes: ReadonlyArray<AxNode> } }).data.nodes),
  );
  const snapshotOnce = (timeoutMs: number) =>
    runOnce(["snapshot", "--json"], timeoutMs).pipe(
      Effect.map(
        (out) => (JSON.parse(out) as { data: { nodes: ReadonlyArray<AxNode> } }).data.nodes,
      ),
    );

  const center = (node: AxNode) => ({
    x: Math.round(node.rect!.x + node.rect!.width / 2),
    y: Math.round(node.rect!.y + node.rect!.height / 2),
  });

  const screenSize = run([
    "screenshot",
    NodePath.join(NodeOS.tmpdir(), "t3-mobile-behavior-screen.png"),
    "--json",
  ]).pipe(
    Effect.map((out) => {
      const { data } = JSON.parse(out) as { data: { logicalWidth: number; logicalHeight: number } };
      return { width: data.logicalWidth, height: data.logicalHeight };
    }),
  );

  return {
    options,
    run,
    runOnce,
    snapshotOnce,
    evaluate,
    evaluateAsync: (expression: string) => evaluate(expression, true),
    state,
    waitFor,
    nodes,
    center,
    open: (path: string) =>
      evaluate(`__t3Behavior.open(${JSON.stringify(`${SCHEME}://${path.replace(/^\//, "")}`)})`),
    openUrl: (url: string) =>
      run(["open", APP_ID, url]).pipe(
        Effect.mapError(
          (error) =>
            new DeviceError({ message: error.message.replaceAll(url, `${SCHEME}://[redacted]`) }),
        ),
      ),
    /** Reloads JS, then opens Home; the app restores the last thread, and split layouts keep one open. */
    reload: Effect.fn("device.reload")(function* (ready: (state: ProbeState) => boolean) {
      yield* evaluate("__t3Behavior.reload()").pipe(Effect.ignore);
      yield* Effect.sleep("2 seconds");
      yield* waitFor("the thread list after reload", ready, 60_000);
      yield* run(["open", APP_ID, `${SCHEME}://`]);
      // Split layouts may keep a thread beside Home, so they get a short wait for the Home route.
      const home = (value: ProbeState) => ready(value) && value.route?.name === "Home";
      const state = yield* waitFor("Home", home, 5_000).pipe(Effect.option);
      if (state._tag === "Some") return state.value;
      return yield* waitFor(
        "the split layout",
        (value) => ready(value) && value.route?.columns === true,
      );
    }),
    recordStart: (withFeed: boolean) => evaluate(`__t3Behavior.recordStart(${withFeed})`),
    recordStop: evaluate("__t3Behavior.recordStop()").pipe(
      Effect.map((value) => JSON.parse(String(value)) as Recording),
    ),
    press: (selector: string) => run(["press", selector]),
    /** Answers a system dialog, which blocks every other press. An app that isn't responding gets its Wait. */
    acceptAlert: run(["alert", "accept"]),
    pressAt: (x: number, y: number) => run(["press", String(x), String(y)]),
    longPress: (selector: string) => run(["longpress", selector, "800"]),
    type: (text: string) => run(["type", text]),
    /** Drags from y1 to y2 at x; a downward drag scrolls the content up. */
    swipe: (x: number, y1: number, y2: number) =>
      run(["swipe", String(x), String(y1), String(x), String(y2)]),
    home: run(["home"]),
    /** The Duo simulator often follows a fold without a hinge reading, so the screen's shape confirms it. */
    fold: (pose: "closed" | "open") =>
      run(["fold", pose]).pipe(
        Effect.catch((error) =>
          screenSize.pipe(
            Effect.filterOrFail(
              ({ width, height }) => (pose === "closed") === width < height,
              () => error,
            ),
          ),
        ),
      ),
    back: run(["back"]),
  };
}

export type Device = ReturnType<typeof makeDevice>;

// UIKit can label the menu cell, its content button, or both for the same action.
const readIosMenuActions = Effect.fn("device.readIosMenuActions")(function* (
  device: Pick<Device, "nodes">,
  label: string,
) {
  const nodes = yield* device.nodes;
  const isCell = (node: AxNode) => node.type === "Cell" || node.kind === "cell";
  const isAvailable = (node: AxNode) =>
    node.enabled === true && node.hittable === true && node.ref !== undefined;
  const parentsOf = (node: AxNode) =>
    node.parentIndex === undefined ? [] : nodes.filter(({ index }) => index === node.parentIndex);
  const items = nodes.filter((node) => node.label === label && isCell(node));
  for (const button of nodes.filter(
    (node) =>
      node.label === label &&
      (node.type === "Button" || node.kind === "button") &&
      // Some snapshots carry no roles. The owning cell then identifies the menu item.
      (node.role === "_UIContextMenuCellContentView" ||
        (node.role === undefined && parentsOf(node).some(isCell))),
  )) {
    const parents = parentsOf(button);
    const parent = parents[0];
    if (
      parents.length !== 1 ||
      parent === undefined ||
      !isCell(parent) ||
      (parent.role !== "_UIContextMenuCell" &&
        (button.role !== undefined || parent.role !== undefined)) ||
      (parent.label !== undefined && parent.label !== "" && parent.label !== label)
    )
      return yield* new DeviceError({
        message: `Expected one iOS context-menu cell owning button "${label}".`,
      });
    const candidateIndex = items.indexOf(parent);
    if (candidateIndex !== -1) items.splice(candidateIndex, 1);
    if (isAvailable(parent)) items.push(button);
  }
  return items.filter(isAvailable);
});

const MENU_ITEM_WAIT_MILLIS = 15_000;

/** An opening menu shows its text before its items can be pressed. Only the reads repeat. */
export const pressIosMenuItem = Effect.fn("device.pressIosMenuItem")(function* (
  device: Pick<Device, "nodes" | "press">,
  label: string,
) {
  const deadline = (yield* Clock.currentTimeMillis) + MENU_ITEM_WAIT_MILLIS;
  let actions = yield* readIosMenuActions(device, label);
  while (actions.length === 0 && (yield* Clock.currentTimeMillis) < deadline) {
    yield* Effect.sleep("250 millis");
    actions = yield* readIosMenuActions(device, label);
  }
  if (actions.length !== 1)
    return yield* new DeviceError({
      message: `Expected one enabled, hittable iOS menu action for "${label}"; observed ${actions.length}.`,
    });
  yield* device.press(`@${actions[0]!.ref}`);
});

/** The caller verifies the exact destination; identical Back chrome does not prove a failed pop. */
export const pressIosNavigationBack = Effect.fn("device.pressIosNavigationBack")(function* (
  device: Pick<Device, "nodes" | "press">,
) {
  // UIKit may label Back with the previous screen's title (for example, "Chats").
  const nodes = yield* device.nodes;
  const bars = new Set(
    nodes
      .filter((node) => node.type === "NavigationBar" || node.kind === "navigation-bar")
      .map((node) => node.index),
  );
  const buttons = nodes.filter(
    (node) =>
      node.identifier === "BackButton" &&
      node.parentIndex !== undefined &&
      bars.has(node.parentIndex) &&
      (node.type === "Button" || node.kind === "button") &&
      node.enabled === true &&
      node.hittable === true &&
      node.ref !== undefined,
  );
  if (buttons.length !== 1)
    return yield* new DeviceError({
      message: `Expected one enabled, hittable iOS navigation Back button; observed ${buttons.length}.`,
    });
  yield* device.press(`@${buttons[0]!.ref}`);
});

export const dismissAndroidDevMenu = Effect.fn("device.dismissAndroidDevMenu")(function* (
  device: Pick<Device, "nodes" | "press">,
) {
  const nodes = (yield* device.nodes).filter(
    (node) => node.bundleId === APP_ID && node.visibleToUser === true,
  );
  if (
    !["T3 Code Dev", "Reload", "Go home", "Open React Native dev menu"].every((label) =>
      nodes.some((node) => node.label === label),
    )
  )
    return;
  const close = nodes.filter(
    (node) => node.label === "Close" && node.enabled === true && node.ref !== undefined,
  );
  if (close.length === 1) yield* device.press(`@${close[0]!.ref}`);
});

type Rect = NonNullable<AxNode["rect"]>;

export type AndroidRowLocation =
  | { readonly _tag: "Ready"; readonly node: AxNode }
  | { readonly _tag: "Scroll"; readonly container: Rect; readonly direction: "down" | "up" }
  | { readonly _tag: "Unavailable"; readonly reason: string };

const isScrollView = (node: AxNode) => node.type?.endsWith("ScrollView") === true;
const contains = (outer: Rect, x: number, y: number) =>
  x >= outer.x && x < outer.x + outer.width && y >= outer.y && y < outer.y + outer.height;

/**
 * Android's accessibility tree omits rows outside a scroll view's viewport and clips rows at its
 * edge, and floating buttons draw over the list. A row is ready only when it lies strictly inside
 * its scroll view and no later, unrelated hittable node covers its center.
 */
export function locateAndroidRow(nodes: ReadonlyArray<AxNode>, label: string): AndroidRowLocation {
  const byIndex = new Map(
    nodes.flatMap((node) => (node.index === undefined ? [] : [[node.index, node]])),
  );
  const ancestors = (node: AxNode) => {
    const chain: AxNode[] = [];
    for (let parent = node.parentIndex; parent !== undefined;) {
      const next = byIndex.get(parent);
      if (!next) break;
      chain.push(next);
      parent = next.parentIndex;
    }
    return chain;
  };
  const rows = nodes.filter(
    (node) =>
      node.label === label &&
      (node.type === "android.widget.Button" || node.kind === "button") &&
      node.rect !== undefined,
  );
  if (rows.length > 1)
    return { _tag: "Unavailable", reason: `${rows.length} rows are labelled "${label}".` };
  const row = rows[0];
  const scrollable = nodes.filter(
    (node) => isScrollView(node) && node.hittable === true && node.rect !== undefined,
  );
  const container = (row ? ancestors(row).find(isScrollView) : undefined) ?? scrollable.at(-1);
  if (!container?.rect) return { _tag: "Unavailable", reason: "No scrollable list is visible." };
  const viewport = container.rect;
  if (!row) return { _tag: "Scroll", container: viewport, direction: "down" };
  const rect = row.rect!;
  if (rect.y <= viewport.y) return { _tag: "Scroll", container: viewport, direction: "up" };
  if (rect.y + rect.height >= viewport.y + viewport.height)
    return { _tag: "Scroll", container: viewport, direction: "down" };
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const related = new Set([row, ...ancestors(row)]);
  const covered = nodes.some(
    (node) =>
      node.hittable === true &&
      node.rect !== undefined &&
      (node.index ?? -1) > (row.index ?? Number.MAX_SAFE_INTEGER) &&
      !related.has(node) &&
      !ancestors(node).includes(row) &&
      contains(node.rect, center.x, center.y),
  );
  if (covered) return { _tag: "Scroll", container: viewport, direction: "down" };
  return { _tag: "Ready", node: row };
}

/** Labelled, on-screen nodes outside the system bars, for a failure to say what it saw. */
function describeAndroidScreen(nodes: ReadonlyArray<AxNode>): string {
  if (nodes.length === 0) return "On screen: nothing; the accessibility tree was empty";
  const labels = nodes.flatMap((node) =>
    node.label && node.visibleToUser !== false && node.systemBar === undefined
      ? [`"${node.label}"`]
      : [],
  );
  return labels.length > 0
    ? `On screen: ${labels.join(", ")}`
    : `On screen: ${nodes.length} node(s), none labelled outside the system bars`;
}

/**
 * A dialog, such as "<app> isn't responding" or "<app> keeps stopping", takes the focused window, so
 * accessibility reads only the dialog and the status bar while the app keeps drawing beneath it.
 * One without a standard title is known by its first text, when the app itself is not in the tree.
 */
function androidDialog(nodes: ReadonlyArray<AxNode>) {
  const shown = nodes.filter(
    (node) => node.label && node.visibleToUser !== false && node.systemBar === undefined,
  );
  const title =
    shown.find((node) => node.identifier?.endsWith(":id/alertTitle")) ??
    (nodes.some((node) => node.bundleId === APP_ID)
      ? undefined
      : shown.find((node) => node.bundleId !== undefined));
  if (!title) return undefined;
  const wait = nodes.find(
    (node) =>
      node.bundleId === "android" &&
      node.identifier === "android:id/aerr_wait" &&
      node.enabled === true &&
      node.ref !== undefined,
  );
  return { title: title.label!, wait };
}

/**
 * Emulators on busy hosts stall their own system apps; Wait keeps one running and returns focus to
 * the app. Only the apps seen stalling on the hosted image are listed.
 */
const SYSTEM_APP_ANRS = ["System UI isn't responding", "Pixel Launcher isn't responding"];
/** In total, whichever system apps stall. */
const ANR_WAIT_PRESSES = 2;
const ANR_CLEAR_READS = 5;

/** Scrolls the row's list a bounded number of times until `locateAndroidRow` finds it ready. */
export const revealAndroidRow = Effect.fn("device.revealAndroidRow")(function* (
  device: Pick<Device, "nodes" | "swipe" | "acceptAlert">,
  label: string,
  maxSwipes = 6,
) {
  const fail = (reason: string, nodes: ReadonlyArray<AxNode>, swipes: number) =>
    new DeviceError({
      message:
        `Android row "${label}" was not revealed after ${swipes} swipe(s): ${reason.replace(/\.$/, "")}. ` +
        describeAndroidScreen(nodes),
    });
  let previous: string | undefined;
  let anrWaits = 0;
  let nodes = yield* device.nodes;
  for (let swipes = 0; ;) {
    const dialog = androidDialog(nodes);
    if (dialog) {
      // Only system apps' ANRs are waited out. Any other dialog, or one that returns, is reported.
      if (!SYSTEM_APP_ANRS.includes(dialog.title) || !dialog.wait || anrWaits >= ANR_WAIT_PRESSES)
        return yield* fail(
          `the dialog "${dialog.title}" covers the screen` +
            (anrWaits > 0 ? ` after ${anrWaits} Wait press(es)` : ""),
          nodes,
          swipes,
        );
      anrWaits++;
      yield* Console.error(`Android showed "${dialog.title}" over the app; pressing Wait.`);
      yield* device.acceptAlert;
      const stayed = (current: ReadonlyArray<AxNode>) =>
        androidDialog(current)?.title === dialog.title;
      for (let read = 0; read < ANR_CLEAR_READS && stayed(nodes); read++)
        nodes = yield* device.nodes;
      if (stayed(nodes))
        return yield* fail(`the dialog "${dialog.title}" stayed after Wait`, nodes, swipes);
      // Another dialog may show in this read alone, so the next pass judges it. Without one, read
      // again: the list may still be settling.
      if (!androidDialog(nodes)) nodes = yield* device.nodes;
      // A swipe the dialog swallowed did not move the list; compare afresh.
      previous = undefined;
      continue;
    }
    const location = locateAndroidRow(nodes, label);
    if (location._tag === "Ready") return location.node;
    if (location._tag === "Unavailable") return yield* fail(location.reason, nodes, swipes);
    const visible = nodes.flatMap((node) =>
      node.label && node.rect && contains(location.container, node.rect.x, node.rect.y)
        ? [`${node.label}@${node.rect.y}`]
        : [],
    );
    const signature = visible.join("|");
    const stuck = signature === previous;
    if (stuck || swipes >= maxSwipes)
      return yield* new DeviceError({
        message:
          `Android row "${label}" was not revealed after ${swipes} swipe(s)` +
          `${stuck ? "; the list stopped moving" : ""}. ` +
          (visible.length > 0
            ? `Visible: ${visible.map((entry) => entry.slice(0, entry.lastIndexOf("@"))).join(", ")}`
            : describeAndroidScreen(nodes)),
      });
    previous = signature;
    // Drag on the left quarter, clear of floating action buttons; an upward drag scrolls down.
    const { x, y, width, height } = location.container;
    const lower = Math.round(y + height * 0.75);
    const upper = Math.round(y + height * 0.25);
    yield* device.swipe(
      Math.round(x + width / 4),
      location.direction === "down" ? lower : upper,
      location.direction === "down" ? upper : lower,
    );
    swipes++;
    nodes = yield* device.nodes;
  }
});

export const dismissIosDevMenu = Effect.fn("device.dismissIosDevMenu")(function* (
  device: Pick<Device, "nodes" | "press" | "run">,
) {
  const snapshot = yield* device.nodes;
  const observed = (
    decision:
      | "application-unavailable"
      | "menu-signature-absent"
      | "close-not-unique"
      | "dismissed",
    closeRef?: string,
  ) => ({ decision, closeRef, nodes: snapshot });
  const apps = snapshot.filter(
    (node) =>
      (node.type === "Application" || node.kind === "application") &&
      node.label === "T3 Code Dev" &&
      node.pid !== undefined,
  );
  if (apps.length !== 1) return observed("application-unavailable");
  const menu = snapshot.filter(
    (node) =>
      node.pid === apps[0]!.pid &&
      node.role === "SwiftUI.AccessibilityNode" &&
      node.hittable === true,
  );
  if (
    !["T3 Code Dev", "Reload", "Go home", "Open DevTools", "Toggle element inspector"].every(
      (label) => menu.some((node) => node.label === label),
    )
  )
    return observed("menu-signature-absent");
  const close = menu.filter(
    (node) =>
      (node.type === "Button" || node.kind === "button") &&
      node.label === "Close" &&
      node.identifier === "xmark" &&
      node.enabled === true &&
      node.ref !== undefined,
  );
  if (close.length !== 1) return observed("close-not-unique");
  yield* device.press(`@${close[0]!.ref}`);
  // iOS exposes underlying app buttons as hittable while Expo's higher window still consumes
  // their touches. Observe the animated menu dismissal before any intended app action.
  yield* device.run(["wait", "absent", 'id="xmark" label="Close"', "15000"], 20_000);
  return observed("dismissed", close[0]!.ref);
});

export const prepareIosNativeInteraction = Effect.fn("device.prepareIosNativeInteraction")(
  function* (
    device: Pick<Device, "nodes" | "press" | "run">,
    ready: Effect.Effect<unknown, DeviceError>,
  ) {
    yield* ready;
    return yield* dismissIosDevMenu(device);
  },
);
