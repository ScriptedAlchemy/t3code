// oxlint-disable effecttsgo/node-builtin-import -- Exercises the inspector and native command transport with local fixtures.
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import * as NodeProcess from "node:process";
import * as NodeVM from "node:vm";
import { expect, it } from "effect-rstest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import {
  APP_ID,
  DeviceError,
  dismissAndroidDevMenu,
  dismissIosDevMenu,
  evaluateInspector,
  makeDevice,
  prepareIosNativeInteraction,
  pressIosNavigationBack,
  pressIosMenuItem,
  revealAndroidRow,
  type AxNode,
} from "./device.ts";

it.live("serves local HTTP requests while a native command is running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = NodeHttp.createServer((_request, response) => response.end("fixture reply"));
      yield* Effect.acquireRelease(
        Effect.promise(async () => {
          server.listen(0, "127.0.0.1");
          await NodeEvents.EventEmitter.once(server, "listening");
        }),
        () => Effect.sync(() => server.close()),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("Expected a TCP address");
      const metro = `http://127.0.0.1:${address.port}`;
      const device = makeDevice({
        agentDevice: NodeProcess.execPath,
        targetArgs: [],
        metro,
        deviceName: "",
      });
      const result = yield* device.runOnce(
        [
          "--input-type=module",
          "--eval",
          `const response = await fetch(${JSON.stringify(metro)}); process.stdout.write(await response.text());`,
        ],
        2_000,
      );
      expect(result).toBe("fixture reply");
    }),
  ),
);

it.live("keeps native command diagnostics from both streams on failure", () =>
  Effect.gen(function* () {
    const device = makeDevice({
      agentDevice: NodeProcess.execPath,
      targetArgs: [],
      metro: "",
      deviceName: "",
    });
    const error = yield* Effect.flip(
      device.runOnce([
        "--eval",
        "console.error('device error'); console.log('device detail'); process.exitCode = 1;",
      ]),
    );
    expect(error.message).toContain("failed: device error\ndevice detail");
  }),
);

const fixture = Effect.fn("device.inspectorFixture")(function* (
  bindingBeforeReply = false,
  protocolError?: "Runtime.addBinding" | "Runtime.evaluate",
) {
  const pending = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const subscriptions = new Set<string>();
  const listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
  const requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  const context = NodeVM.createContext({
    __t3Behavior: {
      nativeFederation() {
        started.resolve();
        return pending.promise;
      },
      state: () => JSON.stringify({ route: "Settings" }),
    },
  });
  let deferredReply: object | undefined;
  let closed = false;
  const emit = (reply: object) => {
    for (const listener of listeners.get("message") ?? []) {
      listener({ data: JSON.stringify(reply) });
    }
  };
  const ws: Socket.WebSocketLike = {
    get readyState() {
      return closed ? 3 : 1;
    },
    addEventListener(type, listener) {
      const entries = listeners.get(type) ?? new Set();
      entries.add(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    close() {
      closed = true;
      subscriptions.clear();
    },
    send(data) {
      const command = JSON.parse(String(data)) as (typeof requests)[number];
      requests.push(command);
      if (command.method === protocolError && command.id < 3) {
        emit({ id: command.id, error: { code: -32601, message: `${protocolError} unavailable` } });
        return;
      }
      if (command.method === "Runtime.addBinding") {
        const name = String(command.params.name);
        subscriptions.add(name);
        context[name] = (payload: string) => {
          if (subscriptions.has(name)) {
            emit({ method: "Runtime.bindingCalled", params: { name, payload } });
          }
          if (deferredReply) {
            emit(deferredReply);
            deferredReply = undefined;
          }
        };
        emit({ id: command.id, result: {} });
      } else if (command.method === "Runtime.removeBinding") {
        // React Native unsubscribes but deliberately leaves the global function installed.
        subscriptions.delete(String(command.params.name));
        emit({ id: command.id, result: {} });
      } else if (command.method === "Runtime.evaluate") {
        try {
          const value: unknown = NodeVM.runInContext(String(command.params.expression), context);
          // Hermes v260318099 accepts awaitPromise but serializes the immediate value.
          const reply = {
            id: command.id,
            result: {
              result: {
                type: typeof value,
                ...(value === undefined ? {} : { value: JSON.parse(JSON.stringify(value)) }),
              },
            },
          };
          if (bindingBeforeReply && subscriptions.size > 0) deferredReply = reply;
          else emit(reply);
        } catch (error) {
          emit({ id: command.id, result: { exceptionDetails: { text: String(error) } } });
        }
      }
    },
  };
  const socket = yield* Socket.fromWebSocket(
    Effect.acquireRelease(Effect.succeed(ws), () => Effect.sync(() => ws.close())),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => pending.resolve(undefined)));
  return {
    socket,
    pending,
    started,
    subscriptions,
    requests,
    context,
    emit,
    closed: () => closed,
  };
});

it.effect.each([false, true])(
  "awaits an asynchronous native receipt when binding notification precedes reply: %s",
  (bindingBeforeReply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const inspector = yield* fixture(bindingBeforeReply);
        const reading = yield* evaluateInspector(
          inspector.socket,
          "__t3Behavior.nativeFederation()",
          true,
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.promise(() => inspector.started.promise);
        expect(reading.pollUnsafe()).toBeUndefined();
        inspector.emit({
          method: "Runtime.bindingCalled",
          params: { name: "unrelated_inspector", payload: JSON.stringify({ value: "wrong" }) },
        });
        const receipt = JSON.stringify({ initialURL: null, savedPage: { pageId: "notes" } });
        inspector.pending.resolve(receipt);
        expect(yield* Fiber.join(reading)).toBe(receipt);
        expect(inspector.subscriptions.size).toBe(0);
        expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
        expect(
          inspector.requests.filter(({ method }) => method === "Runtime.removeBinding"),
        ).toHaveLength(1);
        expect(inspector.closed()).toBe(true);
      }),
    ),
);

it.effect("preserves synchronous probe reads without installing a binding", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inspector = yield* fixture();
      expect(yield* evaluateInspector(inspector.socket, "__t3Behavior.state()")).toBe(
        JSON.stringify({ route: "Settings" }),
      );
      expect(inspector.requests.map(({ method }) => method)).toEqual(["Runtime.evaluate"]);
      expect(inspector.closed()).toBe(true);
    }),
  ),
);

it.effect.each([
  "Promise.reject(new Error('Native persistence failed'))",
  "(() => { throw new Error('Native persistence failed'); })()",
])("reports %s without leaving a binding", (expression) =>
  Effect.scoped(
    Effect.gen(function* () {
      const inspector = yield* fixture();
      const exit = yield* evaluateInspector(inspector.socket, expression, true).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "DeviceError",
          message: expect.stringContaining("Native persistence failed"),
        });
      }
      expect(inspector.subscriptions.size).toBe(0);
      expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
      expect(inspector.closed()).toBe(true);
    }),
  ),
);

it.effect.each(["Runtime.addBinding", "Runtime.evaluate"] as const)(
  "reports a %s protocol failure and releases its subscription",
  (method) =>
    Effect.scoped(
      Effect.gen(function* () {
        const inspector = yield* fixture(false, method);
        const exit = yield* evaluateInspector(
          inspector.socket,
          "__t3Behavior.nativeFederation()",
          true,
        ).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: "DeviceError",
            message: `Inspector: ${method} unavailable`,
          });
        }
        expect(inspector.subscriptions.size).toBe(0);
        expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
        expect(inspector.closed()).toBe(true);
      }),
    ),
);

it.effect("releases a pending native receipt on cancellation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inspector = yield* fixture();
      const reading = yield* evaluateInspector(
        inspector.socket,
        "__t3Behavior.nativeFederation()",
        true,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.promise(() => inspector.started.promise);
      expect(inspector.subscriptions.size).toBe(1);
      expect(reading.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(reading);
      expect(inspector.subscriptions.size).toBe(0);
      expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
      expect(inspector.closed()).toBe(true);
    }),
  ),
);

it.effect("selects one iOS menu action exposed as a labelled cell or its content button", () =>
  Effect.gen(function* () {
    const itemWithoutRef: AxNode = {
      label: "Native note",
      type: "Cell",
      kind: "cell",
      enabled: true,
      hittable: true,
    };
    const item: AxNode = { ...itemWithoutRef, ref: "e43~s915006" };
    const collection: AxNode = {
      ...item,
      ref: "e42~s915006",
      type: "CollectionView",
      kind: "collection",
    };
    const selectors: string[] = [];
    const press = (selector: string) =>
      Effect.sync(() => {
        selectors.push(selector);
        return "";
      });
    yield* pressIosMenuItem({ nodes: Effect.succeed([collection, item]), press }, "Native note");
    expect(selectors).toEqual(["@e43~s915006"]);

    const contentCell: AxNode = {
      index: 36,
      parentIndex: 35,
      ref: "e37",
      type: "Cell",
      kind: "cell",
      role: "_UIContextMenuCell",
      enabled: true,
      hittable: true,
    };
    const contentButton: AxNode = {
      index: 37,
      parentIndex: 36,
      ref: "e38",
      type: "Button",
      kind: "button",
      role: "_UIContextMenuCellContentView",
      label: "Native note",
      enabled: true,
      hittable: true,
    };
    const labelledContentCell: AxNode = { ...contentCell, label: "Native note" };
    for (const cell of [contentCell, labelledContentCell]) {
      yield* pressIosMenuItem(
        { nodes: Effect.succeed([collection, cell, contentButton]), press },
        "Native note",
      );
    }
    const expectedSelectors = ["@e43~s915006", "@e38", "@e38"];
    expect(selectors).toEqual(expectedSelectors);

    const { ref: _buttonRef, ...buttonWithoutRef } = contentButton;
    const { parentIndex: _parentIndex, ...buttonWithoutParent } = contentButton;
    const { index: _cellIndex, ...cellWithoutIndex } = contentCell;
    const { ref: _cellRef, ...cellWithoutRef } = contentCell;
    for (const nodes of [
      [collection],
      [item, { ...item, ref: "e44~s915006" }],
      [{ ...item, enabled: false }],
      [{ ...item, hittable: false }],
      [itemWithoutRef],
      [contentButton],
      [cellWithoutIndex, buttonWithoutParent],
      [labelledContentCell, { ...contentCell, ref: "e39" }, contentButton],
      [contentCell, { ...contentButton, role: "UIButton" }],
      [{ ...collection, index: 36 }, contentButton],
      [{ ...contentCell, label: "Federated notes" }, contentButton],
      [labelledContentCell, { ...contentButton, enabled: false }],
      [labelledContentCell, { ...contentButton, hittable: false }],
      [labelledContentCell, buttonWithoutRef],
      [{ ...labelledContentCell, enabled: false }, contentButton],
      [{ ...labelledContentCell, hittable: false }, contentButton],
      [cellWithoutRef, contentButton],
      [item, contentCell, contentButton],
      [labelledContentCell, contentButton, { ...contentButton, index: 38, ref: "e39" }],
      [
        contentCell,
        contentButton,
        { ...contentCell, index: 38, ref: "e39" },
        { ...contentButton, index: 39, parentIndex: 38, ref: "e40" },
      ],
    ]) {
      const attempt = yield* pressIosMenuItem(
        { nodes: Effect.succeed(nodes), press },
        "Native note",
      ).pipe(Effect.exit, Effect.forkChild);
      yield* TestClock.adjust("20 seconds");
      expect((yield* Fiber.join(attempt))._tag).toBe("Failure");
    }
    expect(selectors).toEqual(expectedSelectors);
  }),
);

it.effect("selects an iOS menu action from snapshots that carry no roles", () =>
  Effect.gen(function* () {
    const usable = { enabled: true, hittable: true };
    const cell = (index: number, label?: string): AxNode => ({
      ...usable,
      index,
      parentIndex: 1,
      ref: `e${index + 1}`,
      type: "Cell",
      ...(label === undefined ? {} : { label }),
    });
    const button = (index: number, label: string): AxNode => ({
      ...usable,
      index,
      parentIndex: index - 1,
      ref: `e${index + 1}`,
      type: "Button",
      label,
    });
    const menu: AxNode = { ...usable, index: 1, ref: "e2", type: "CollectionView" };
    const outside: AxNode = { ...button(9, "Federated notes"), parentIndex: 0 };
    const pressed = Effect.fn(function* (nodes: ReadonlyArray<AxNode>) {
      const selectors: string[] = [];
      yield* pressIosMenuItem(
        {
          nodes: Effect.succeed(nodes),
          press: (selector) =>
            Effect.sync(() => {
              selectors.push(selector);
              return "";
            }),
        },
        "Federated notes",
      );
      return selectors;
    });
    // iOS 27.3 has reported the same menu both ways, with the label on the cell or only inside it.
    for (const labelled of [false, true]) {
      const items = ["Native note", "Federated notes"].flatMap((label, item) => [
        cell(2 + item * 2, labelled ? label : undefined),
        button(3 + item * 2, label),
      ]);
      expect(yield* pressed([menu, ...items])).toEqual(["@e6"]);
      expect(yield* pressed([menu, ...items, outside])).toEqual(["@e6"]);
    }
  }),
);

it.effect("waits for an opening iOS menu and presses its item once", () =>
  Effect.gen(function* () {
    const item: AxNode = {
      ref: "e7",
      label: "Federated notes",
      type: "Cell",
      kind: "cell",
      enabled: true,
      hittable: true,
    };
    const screens = [[], [{ ...item, hittable: false }], [item]];
    let reads = 0;
    const selectors: string[] = [];
    const attempt = yield* pressIosMenuItem(
      {
        nodes: Effect.sync(() => screens[Math.min(reads++, screens.length - 1)]!),
        press: (selector) =>
          Effect.sync(() => {
            selectors.push(selector);
            return "";
          }),
      },
      "Federated notes",
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    yield* Fiber.join(attempt);
    expect(selectors).toEqual(["@e7"]);
    expect(reads).toBe(3);
  }),
);

it.effect("refuses two matching iOS menu items without waiting", () =>
  Effect.gen(function* () {
    const item: AxNode = { ref: "e7", label: "Notes", type: "Cell", enabled: true, hittable: true };
    let reads = 0;
    const result = yield* pressIosMenuItem(
      {
        nodes: Effect.sync(() => {
          reads++;
          return [item, { ...item, ref: "e8" }];
        }),
        press: () => Effect.die("An ambiguous item must not be pressed."),
      },
      "Notes",
    ).pipe(Effect.exit);
    expect(result._tag).toBe("Failure");
    expect(reads).toBe(1);
  }),
);

const iosBackFixture = (transform: (nodes: AxNode[]) => AxNode[] = (nodes) => nodes) => {
  const nodes = transform([
    {
      ref: "e15",
      parentIndex: 3,
      identifier: "BackButton",
      label: "Back",
      type: "Button",
      kind: "button",
      enabled: true,
      hittable: true,
      rect: { x: 16, y: 62, width: 44, height: 44 },
    },
  ]);
  const state = { route: "NativePluginPage", draft: "Keep the native draft.", presses: 0 };
  const selectors: string[] = [];
  const press = (selector: string) =>
    Effect.sync(() => {
      selectors.push(selector);
      state.presses++;
      state.route = "Thread";
      return "";
    });
  return {
    state,
    selectors,
    nodes: Effect.succeed([{ index: 3, type: "NavigationBar" }, ...nodes]),
    press,
    // The pinned driver reports this successful pop as unknown when both screens' Back chrome
    // is identical. Retrying this action would pop the destination Thread as well.
    back: press("@e15").pipe(
      Effect.andThen(
        Effect.fail(
          new DeviceError({
            message:
              "back pressed the navigation bar back button, but its back buttons did not change. This is an unknown outcome.",
          }),
        ),
      ),
    ),
  };
};

it.effect("presses iOS Back once when the destination preserves the same Back button", () =>
  Effect.gen(function* () {
    const device = iosBackFixture();
    const before = yield* device.nodes;
    yield* pressIosNavigationBack(device);
    expect(device.state).toEqual({ route: "Thread", draft: "Keep the native draft.", presses: 1 });
    expect(device.selectors).toEqual(["@e15"]);
    expect(yield* device.nodes).toEqual(before);
  }),
);

it.effect("presses the native Back button labelled with the previous screen title", () =>
  Effect.gen(function* () {
    const device = iosBackFixture((nodes) => nodes.map((node) => ({ ...node, label: "Chats" })));
    yield* pressIosNavigationBack(device);
    expect(device.selectors).toEqual(["@e15"]);
  }),
);

it.effect.each([
  {
    name: "a BackButton outside the navigation bar",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, parentIndex: 7 })),
  },
  {
    name: "a disabled Back button",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, enabled: false })),
  },
  {
    name: "a non-hittable Back button",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, hittable: false })),
  },
  {
    name: "a product Back lookalike",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, identifier: "ProductBack" })),
  },
  {
    name: "an unreferenced Back button",
    transform: (nodes: AxNode[]) => nodes.map(({ ref: _ref, ...node }) => node),
  },
  {
    name: "ambiguous Back buttons",
    transform: (nodes: AxNode[]) => [...nodes, { ...nodes[0]!, ref: "e16" }],
  },
])("rejects $name without a native press", ({ transform }) =>
  Effect.gen(function* () {
    const device = iosBackFixture(transform);
    const error = yield* pressIosNavigationBack(device).pipe(Effect.flip);
    expect(error.message).toContain("Expected one enabled, hittable iOS navigation Back button");
    expect(device.selectors).toEqual([]);
    expect(device.state).toEqual({
      route: "NativePluginPage",
      draft: "Keep the native draft.",
      presses: 0,
    });
  }),
);

const androidMenuFixture = (transform: (nodes: AxNode[]) => AxNode[] = (nodes) => nodes) => {
  const menu = transform(
    [
      "T3 Code Dev",
      "Runtime version: 2.4.0",
      "Close",
      "Reload",
      "Go home",
      "Open React Native dev menu",
    ].map((label, index) => ({
      label,
      ref: `e${index + 1}`,
      bundleId: APP_ID,
      enabled: true,
      visibleToUser: true,
    })),
  );
  const state = {
    menuOpen: true,
    route: "NativePluginPage",
    draft: "Keep this original native draft.",
    launches: 1,
  };
  const page: AxNode[] = [
    { label: "Native extension nested bundle resolved", bundleId: APP_ID },
    { label: "Restored native view", bundleId: APP_ID },
  ];
  return {
    state,
    nodes: Effect.sync(() => (state.menuOpen ? menu : page)),
    press: (selector: string) =>
      Effect.gen(function* () {
        const node = menu.find((entry) => selector === `@${entry.ref}`);
        if (!node || !node.enabled)
          return yield* new DeviceError({ message: `No enabled node for ${selector}.` });
        if (node.label === "Close") state.menuOpen = false;
        else if (node.label === "Go home") state.route = "DevLauncher";
        else if (node.label === "Reload") state.launches++;
        else return yield* new DeviceError({ message: `Unexpected action ${node.label}.` });
        return "";
      }),
  };
};

it.effect("uncovers the cold-restored page by closing only the Android Expo menu", () =>
  Effect.gen(function* () {
    const device = androidMenuFixture();
    expect((yield* device.nodes).some(({ label }) => label === "Restored native view")).toBe(false);
    yield* dismissAndroidDevMenu(device);
    expect((yield* device.nodes).map(({ label }) => label)).toContain("Restored native view");
    expect(device.state).toEqual({
      menuOpen: false,
      route: "NativePluginPage",
      draft: "Keep this original native draft.",
      launches: 1,
    });
    yield* dismissAndroidDevMenu(device);
    expect(device.state.menuOpen).toBe(false);
  }),
);

it.effect.each([
  {
    name: "a product or error dialog",
    transform: (nodes: AxNode[]) =>
      nodes.filter(({ label }) => ["Close", "Reload"].includes(label ?? "")),
  },
  {
    name: "another app's menu",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, bundleId: "another.app" })),
  },
  {
    name: "a hidden menu signature",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, visibleToUser: false })),
  },
  {
    name: "a menu without an enabled Close control",
    transform: (nodes: AxNode[]) =>
      nodes.map((node) => ({ ...node, enabled: node.label !== "Close" })),
  },
])("leaves $name untouched", ({ transform }) =>
  Effect.gen(function* () {
    const device = androidMenuFixture(transform);
    const before = yield* device.nodes;
    yield* dismissAndroidDevMenu(device);
    expect(yield* device.nodes).toEqual(before);
    expect(device.state).toEqual({
      menuOpen: true,
      route: "NativePluginPage",
      draft: "Keep this original native draft.",
      launches: 1,
    });
  }),
);

const iosMenuFixture = Effect.fn("device.iosMenuFixture")(function* (
  transform: (nodes: AxNode[]) => AxNode[] = (nodes) => nodes,
  holdDismissal = false,
  presentation: "ready" | "absent" | "partial" = "ready",
) {
  const dismissed = yield* Deferred.make<void>();
  const closePressed = yield* Deferred.make<void>();
  const state = {
    menuOpen: true,
    draft: "Keep the restored draft. ",
    insertPresses: 0,
    route: "NativePluginPage",
  };
  const selectors: string[] = [];
  let nativeReady = presentation === "ready";
  const page: AxNode[] = [
    { type: "Application", label: "T3 Code Dev", pid: 63578 },
    {
      type: "Button",
      label: "Insert note",
      ref: "e15",
      pid: 63578,
      enabled: true,
      hittable: true,
    },
  ];
  const menu = transform([
    ...["T3 Code Dev", "Reload", "Go home", "Open DevTools", "Toggle element inspector"].map(
      (label) => ({ label, role: "SwiftUI.AccessibilityNode", pid: 63578, hittable: true }),
    ),
    {
      type: "Button",
      role: "SwiftUI.AccessibilityNode",
      label: "Close",
      identifier: "xmark",
      ref: "e20",
      pid: 63578,
      enabled: true,
      hittable: true,
    },
  ]);
  const finishDismissal = Effect.sync(() => {
    state.menuOpen = false;
  }).pipe(Effect.andThen(Deferred.succeed(dismissed, undefined)));
  return {
    state,
    selectors,
    closePressed,
    finishDismissal,
    nativeReady: Effect.sync(() => {
      nativeReady = true;
    }),
    nodes: Effect.sync(() =>
      state.menuOpen
        ? [
            ...page,
            ...(nativeReady
              ? menu
              : presentation === "partial"
                ? menu.filter(({ label }) => label === "T3 Code Dev" || label === "Close")
                : []),
          ]
        : page,
    ),
    run: () => Deferred.await(dismissed).pipe(Effect.as("")),
    press: (selector: string) =>
      Effect.gen(function* () {
        selectors.push(selector);
        if (selector === "@e20") {
          yield* Deferred.succeed(closePressed, undefined);
          if (!holdDismissal) yield* finishDismissal;
        } else if (selector === 'label="Insert note"') {
          state.insertPresses++;
          // Expo's higher window consumes this backdrop touch even though AX marks the app
          // button enabled and hittable. Only a later touch can reach the app callback.
          if (state.menuOpen) yield* finishDismissal;
          else state.draft += "Inserted note. ";
        } else return yield* new DeviceError({ message: `Unexpected action ${selector}.` });
        return "";
      }),
  };
});

it.effect.each(["ready", "absent", "partial"] as const)(
  "waits for native readiness before dismissing an initially %s iOS Expo menu and inserting once",
  (presentation) =>
    Effect.gen(function* () {
      const device = yield* iosMenuFixture(undefined, false, presentation);
      expect((yield* device.nodes).find(({ label }) => label === "Insert note")).toMatchObject({
        enabled: true,
        hittable: true,
      });
      const decision = yield* prepareIosNativeInteraction(device, device.nativeReady);
      yield* device.press('label="Insert note"');
      expect(device.state).toEqual({
        menuOpen: false,
        draft: "Keep the restored draft. Inserted note. ",
        insertPresses: 1,
        route: "NativePluginPage",
      });
      expect(decision).toMatchObject({ decision: "dismissed", closeRef: "e20" });
      expect(decision.nodes).toContainEqual(
        expect.objectContaining({ label: "Close", identifier: "xmark", ref: "e20" }),
      );
      yield* dismissIosDevMenu(device);
      expect(device.selectors).toEqual(["@e20", 'label="Insert note"']);
    }),
);

it.effect("waits for the iOS Expo menu to disappear after pressing Close", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* iosMenuFixture(undefined, true);
      const closing = yield* dismissIosDevMenu(device).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.await(device.closePressed);
      expect(closing.pollUnsafe()).toBeUndefined();
      expect(device.state.menuOpen).toBe(true);
      yield* device.finishDismissal;
      yield* Fiber.join(closing);
      expect(device.state.menuOpen).toBe(false);
      expect(device.selectors).toEqual(["@e20"]);
    }),
  ),
);

it.effect.each([
  {
    name: "an ordinary Close dialog",
    transform: (nodes: AxNode[]) => nodes.filter(({ label }) => label === "Close"),
  },
  {
    name: "another process's menu",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, pid: 1 })),
  },
  {
    name: "a disabled Close control",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, enabled: false })),
  },
  {
    name: "a hidden menu",
    transform: (nodes: AxNode[]) => nodes.map((node) => ({ ...node, hittable: false })),
  },
  {
    name: "ambiguous Close controls",
    transform: (nodes: AxNode[]) => [...nodes, { ...nodes.at(-1)!, ref: "e21" }],
  },
])("does not dismiss $name on iOS", ({ transform }) =>
  Effect.gen(function* () {
    const device = yield* iosMenuFixture(transform);
    yield* dismissIosDevMenu(device);
    expect(device.state.menuOpen).toBe(true);
    expect(device.selectors).toEqual([]);
  }),
);

// Shaped after the hosted Pixel snapshot: a list viewport from y=365 to y=2756, a New thread
// button floating over its lower right, and rows outside the viewport absent from the tree.
const androidSettingsFixture = (
  labels: ReadonlyArray<string>,
  initialOffset = 0,
  fabRect = { x: 883, y: 2504, width: 501, height: 196 },
) => {
  const viewport = { x: 0, y: 365, width: 1440, height: 2391 };
  const rowHeight = 172;
  const padding = 49;
  const max = Math.max(0, padding * 2 + labels.length * rowHeight - viewport.height);
  expect(initialOffset).toBeLessThanOrEqual(max);
  const state = { offset: initialOffset, swipes: [] as Array<[number, number, number]> };
  const nodes = Effect.sync((): AxNode[] => {
    const list: AxNode = {
      index: 1,
      type: "android.widget.ScrollView",
      hittable: true,
      visibleToUser: true,
      rect: viewport,
    };
    const rows = labels.flatMap((label, position): AxNode[] => {
      const top = viewport.y + padding + position * rowHeight - state.offset;
      const bottom = top + rowHeight;
      const clippedTop = Math.max(top, viewport.y);
      const clippedBottom = Math.min(bottom, viewport.y + viewport.height);
      if (clippedBottom <= clippedTop) return [];
      const rect = { x: 61, y: clippedTop, width: 1318, height: clippedBottom - clippedTop };
      const index = 10 + position * 2;
      return [
        {
          index,
          parentIndex: 1,
          type: "android.widget.Button",
          label,
          enabled: true,
          hittable: true,
          rect,
        },
        { index: index + 1, parentIndex: index, type: "android.widget.TextView", label, rect },
      ];
    });
    const fab: AxNode = {
      index: 1_000,
      type: "android.widget.Button",
      label: "New thread",
      hittable: true,
      rect: fabRect,
    };
    return [list, ...rows, fab].map((node) => ({ ...node, bundleId: APP_ID }));
  });
  return {
    state,
    nodes,
    swipe: (x: number, y1: number, y2: number) =>
      Effect.sync(() => {
        state.swipes.push([x, y1, y2]);
        state.offset = Math.min(max, Math.max(0, state.offset + (y1 - y2)));
        return "";
      }),
    acceptAlert: Effect.die("no alert expected"),
  };
};

const settingsRows = [
  "Environments, 1",
  "General",
  "Appearance",
  "Thread rows",
  "Chat",
  "Navigation tabs",
  "Keyboard",
  "Voice",
  "Providers",
  "Threads",
  "Scheduled tasks",
  "Projects",
  "Source control & issues",
  "Worktrees",
  "Federated notes",
  "Maintenance",
  "Labs",
  "About",
  "Archive",
];

it.effect("scrolls an Android Settings row below the fold into an uncovered position", () =>
  Effect.gen(function* () {
    const device = androidSettingsFixture(settingsRows);
    const before = yield* device.nodes;
    expect(before.some((node) => node.label === "Federated notes")).toBe(false);
    const row = yield* revealAndroidRow(device, "Federated notes");
    expect(row.type).toBe("android.widget.Button");
    expect(device.state.swipes.length).toBeGreaterThan(0);
    // Drags stay on the list and clear of the floating button.
    for (const [x, y1, y2] of device.state.swipes) {
      expect(x).toBeLessThan(883);
      expect(Math.min(y1, y2)).toBeGreaterThan(365);
      expect(Math.max(y1, y2)).toBeLessThan(2756);
    }
    const { y, height } = row.rect!;
    expect(y).toBeGreaterThan(365);
    expect(y + height).toBeLessThan(2756);
    expect(y + height / 2 < 2504 || y + height / 2 > 2700).toBe(true);
  }),
);

it.effect("does not scroll an Android row that is already ready", () =>
  Effect.gen(function* () {
    const device = androidSettingsFixture(["Federated notes", "Labs"]);
    yield* revealAndroidRow(device, "Federated notes");
    expect(device.state.swipes).toEqual([]);
  }),
);

it.effect("scrolls back up to an Android row above the viewport", () =>
  Effect.gen(function* () {
    // Chat (row 4) is clipped against the top edge.
    const device = androidSettingsFixture(settingsRows, 49 + 4 * 172 + 100);
    yield* revealAndroidRow(device, "Chat");
    expect(device.state.swipes.length).toBe(1);
    const [[, y1, y2]] = device.state.swipes as [[number, number, number]];
    expect(y2).toBeGreaterThan(y1);
  }),
);

it.effect.each([
  { name: "beside", fab: undefined, swipes: 0 },
  { name: "over the center of", fab: { x: 0, y: 2504, width: 1440, height: 196 }, swipes: 1 },
])("presses or moves an Android row with a floating button $name it", ({ fab, swipes }) =>
  Effect.gen(function* () {
    // Federated notes (row 14) centered at y=2600, level with New thread.
    const device = androidSettingsFixture(settingsRows, 365 + 49 + 14 * 172 + 86 - 2600, fab);
    const start = yield* device.nodes;
    const covered = start.find(
      (node) => node.label === "Federated notes" && node.type === "android.widget.Button",
    );
    expect(covered?.rect?.y).toBeLessThan(2600);
    expect(covered!.rect!.y + covered!.rect!.height).toBeGreaterThan(2600);
    yield* revealAndroidRow(device, "Federated notes");
    expect(device.state.swipes.length).toBe(swipes);
  }),
);

it.effect("fails with the visible rows when the list ends without the Android row", () =>
  Effect.gen(function* () {
    const device = androidSettingsFixture(
      settingsRows.filter((label) => label !== "Federated notes"),
    );
    const error = yield* revealAndroidRow(device, "Federated notes").pipe(Effect.flip);
    expect(error.message).toContain('Android row "Federated notes" was not revealed');
    expect(error.message).toContain("the list stopped moving");
    expect(error.message).toContain("Archive");
    expect(device.state.swipes.length).toBeLessThanOrEqual(6);
  }),
);

// Shaped after the hosted failure at 0ad334680a: Android's ANR dialog takes the focused window,
// so the snapshot holds only the status bar and the dialog, not the app drawn beneath it.
const androidAnrNodes = (title: string): AxNode[] => [
  {
    index: 0,
    type: "android.widget.TextView",
    label: "9:51",
    identifier: "com.android.systemui:id/clock",
    bundleId: "com.android.systemui",
    systemBar: "status",
    visibleToUser: true,
    rect: { x: 64, y: 44, width: 138, height: 57 },
  },
  {
    index: 11,
    type: "android.widget.TextView",
    label: title,
    identifier: "android:id/alertTitle",
    bundleId: "android",
    visibleToUser: true,
    rect: { x: 177, y: 1366, width: 1086, height: 93 },
  },
  {
    index: 15,
    ref: "e16",
    type: "android.widget.Button",
    label: "Close app",
    identifier: "android:id/aerr_close",
    bundleId: "android",
    enabled: true,
    hittable: true,
    visibleToUser: true,
    rect: { x: 93, y: 1512, width: 1254, height: 168 },
  },
  {
    index: 16,
    ref: "e17",
    type: "android.widget.Button",
    label: "Wait",
    identifier: "android:id/aerr_wait",
    bundleId: "android",
    enabled: true,
    hittable: true,
    visibleToUser: true,
    rect: { x: 93, y: 1680, width: 1254, height: 168 },
  },
];

/** Settings beneath ANR dialogs; `shown(presses, readsSincePress)` decides each snapshot. */
const androidAnrFixture = (
  title: string | ((presses: number) => string),
  shown: (presses: number, readsSincePress: number) => boolean,
) => {
  const settings = androidSettingsFixture(["Federated notes", "Labs"]);
  const state = { presses: [] as string[], readsSincePress: 0 };
  return {
    state,
    swipe: settings.swipe,
    acceptAlert: Effect.sync(() => {
      state.presses.push("Wait");
      state.readsSincePress = 0;
      return "";
    }),
    nodes: Effect.suspend(() =>
      shown(state.presses.length, state.readsSincePress++)
        ? Effect.succeed(
            androidAnrNodes(typeof title === "string" ? title : title(state.presses.length)),
          )
        : settings.nodes,
    ),
  };
};

it.effect.each(["System UI", "Pixel Launcher"])(
  "presses Wait on %s's ANR dialog over Settings, then reveals the row",
  (app) =>
    Effect.gen(function* () {
      const device = androidAnrFixture(`${app} isn't responding`, (presses) => presses === 0);
      const row = yield* revealAndroidRow(device, "Federated notes");
      expect(row.label).toBe("Federated notes");
      expect(device.state.presses).toEqual(["Wait"]);
    }),
);

it.effect("waits out both system apps when one ANR dialog follows the other", () =>
  Effect.gen(function* () {
    const device = androidAnrFixture(
      (presses) => `${presses === 0 ? "Pixel Launcher" : "System UI"} isn't responding`,
      (presses) => presses < 2,
    );
    const row = yield* revealAndroidRow(device, "Federated notes");
    expect(row.label).toBe("Federated notes");
    expect(device.state.presses).toEqual(["Wait", "Wait"]);
  }),
);

it.effect.each([
  { name: "stays", shown: () => true },
  {
    name: "shows only in the read that ends the wait",
    shown: (presses: number, reads: number) => presses === 0 || reads === 0,
  },
])("names the app's own ANR when it follows a system app's and $name", ({ shown }) =>
  Effect.gen(function* () {
    const device = androidAnrFixture(
      (presses) => `${presses === 0 ? "Pixel Launcher" : "T3 Code Dev"} isn't responding`,
      shown,
    );
    const error = yield* revealAndroidRow(device, "Federated notes").pipe(Effect.flip);
    expect(error.message).toContain(
      'the dialog "T3 Code Dev isn\'t responding" covers the screen after 1 Wait press(es)',
    );
    expect(device.state.presses).toEqual(["Wait"]);
  }),
);

it.effect("keeps scrolling after System UI's ANR dialog swallows a swipe", () =>
  Effect.gen(function* () {
    const settings = androidSettingsFixture(settingsRows);
    const state = { reads: 0, presses: [] as string[], swipes: 0 };
    const device = {
      // The dialog appears over the first swipe, which leaves the list where it was.
      swipe: (x: number, y1: number, y2: number) =>
        state.swipes++ === 0 ? Effect.succeed("") : settings.swipe(x, y1, y2),
      acceptAlert: Effect.sync(() => (state.presses.push("Wait"), "")),
      nodes: Effect.suspend(() =>
        state.reads++ === 1
          ? Effect.succeed(androidAnrNodes("System UI isn't responding"))
          : settings.nodes,
      ),
    };
    const row = yield* revealAndroidRow(device, "Federated notes");
    expect(row.label).toBe("Federated notes");
    expect(state.presses).toEqual(["Wait"]);
  }),
);

it.effect.each([
  {
    name: "the app's own ANR without pressing anything",
    title: "T3 Code Dev isn't responding",
    shown: () => true,
    presses: [],
    reason: 'the dialog "T3 Code Dev isn\'t responding" covers the screen',
  },
  {
    name: "an unlisted app's ANR without pressing anything",
    title: "Messages isn't responding",
    shown: () => true,
    presses: [],
    reason: 'the dialog "Messages isn\'t responding" covers the screen',
  },
  ...["Other Pixel Launcher", "System UI Tuner"].map((app) => ({
    name: `the ANR of ${app}, whose name only contains a system app's`,
    title: `${app} isn't responding`,
    shown: () => true,
    presses: [],
    reason: `the dialog "${app} isn't responding" covers the screen`,
  })),
  {
    name: "Pixel Launcher's ANR that returns after two Waits",
    title: "Pixel Launcher isn't responding",
    shown: (presses: number, reads: number) => presses === 0 || reads > 0,
    presses: ["Wait", "Wait"],
    reason:
      'the dialog "Pixel Launcher isn\'t responding" covers the screen after 2 Wait press(es)',
  },
  {
    name: "System UI's ANR that returns after two Waits",
    title: "System UI isn't responding",
    // Each Wait clears the dialog for one read before System UI stalls again.
    shown: (presses: number, reads: number) => presses === 0 || reads > 0,
    presses: ["Wait", "Wait"],
    reason: 'the dialog "System UI isn\'t responding" covers the screen after 2 Wait press(es)',
  },
  {
    name: "System UI's ANR that stays after Wait",
    title: "System UI isn't responding",
    shown: () => true,
    presses: ["Wait"],
    reason: 'the dialog "System UI isn\'t responding" stayed after Wait',
  },
])("fails naming $name", ({ title, shown, presses, reason }) =>
  Effect.gen(function* () {
    const device = androidAnrFixture(title, shown);
    const error = yield* revealAndroidRow(device, "Federated notes").pipe(Effect.flip);
    expect(error.message).toContain(reason);
    expect(error.message).toContain(`On screen: "${title}", "Close app", "Wait"`);
    expect(device.state.presses).toEqual(presses);
  }),
);

/** One labelled node over the status bar, as a dialog leaves the accessibility tree. */
const androidDialogNodes = (label: string, bundleId: string, identifier?: string): AxNode[] => [
  androidAnrNodes("")[0]!,
  { index: 11, label, bundleId, ...(identifier ? { identifier } : {}), visibleToUser: true },
];

it.effect.each([
  { title: "T3 Code Dev keeps stopping", bundleId: "android", identifier: "android:id/alertTitle" },
  { title: "Could not load", bundleId: APP_ID, identifier: `${APP_ID}:id/alertTitle` },
  {
    title: "Allow T3 Code Dev to send you notifications?",
    bundleId: "com.google.android.permissioncontroller",
    identifier: "com.android.permissioncontroller:id/permission_message",
  },
  { title: "Choose an app", bundleId: "com.android.settings", identifier: undefined },
])(
  "fails naming the dialog $title seen only in the read that ends a Wait",
  ({ title, bundleId, identifier }) =>
    Effect.gen(function* () {
      const settings = androidSettingsFixture(["Federated notes", "Labs"]);
      for (const waits of [["Pixel Launcher"], ["Pixel Launcher", "System UI"]]) {
        const screens = [
          ...waits.map((app) => androidAnrNodes(`${app} isn't responding`)),
          androidDialogNodes(title, bundleId, identifier),
        ];
        const presses: string[] = [];
        const result = yield* revealAndroidRow(
          {
            nodes: Effect.suspend(() => {
              const screen = screens.shift();
              return screen ? Effect.succeed(screen) : settings.nodes;
            }),
            swipe: settings.swipe,
            acceptAlert: Effect.sync(() => (presses.push("Wait"), "")),
          },
          "Federated notes",
        ).pipe(Effect.match({ onSuccess: () => "revealed", onFailure: (error) => error.message }));
        expect(result).toContain(`the dialog "${title}" covers the screen`);
        expect(presses).toEqual(waits.map(() => "Wait"));
      }
    }),
);

it.effect("reads again when only the status bar shows after a Wait", () =>
  Effect.gen(function* () {
    const settings = androidSettingsFixture(["Federated notes", "Labs"]);
    const screens = [androidAnrNodes("System UI isn't responding"), [androidAnrNodes("")[0]!]];
    const row = yield* revealAndroidRow(
      {
        nodes: Effect.suspend(() => {
          const screen = screens.shift();
          return screen ? Effect.succeed(screen) : settings.nodes;
        }),
        swipe: settings.swipe,
        acceptAlert: Effect.succeed(""),
      },
      "Federated notes",
    );
    expect(row.label).toBe("Federated notes");
  }),
);

it.effect.each([
  {
    name: "content but no list",
    nodes: [{ index: 3, label: "Loading", rect: { x: 0, y: 900, width: 1440, height: 80 } }],
    screen: 'On screen: "Loading"',
  },
  {
    name: "an empty tree",
    nodes: [],
    screen: "On screen: nothing; the accessibility tree was empty",
  },
])("fails at once on $name and says what was on screen", ({ nodes, screen }) =>
  Effect.gen(function* () {
    let reads = 0;
    const device = {
      nodes: Effect.sync((): AxNode[] => (reads++, nodes)),
      swipe: () => Effect.die("no swipe expected"),
      acceptAlert: Effect.die("no alert expected"),
    };
    const error = yield* revealAndroidRow(device, "Federated notes").pipe(Effect.flip);
    expect(error.message).toContain("No scrollable list is visible.");
    expect(error.message).toContain(screen);
    expect(reads).toBe(1);
  }),
);

it.effect("says what was on screen when the Android list holds no labelled rows", () =>
  Effect.gen(function* () {
    const device = androidSettingsFixture([], 0, { x: 883, y: 2800, width: 501, height: 196 });
    const error = yield* revealAndroidRow(device, "Federated notes").pipe(Effect.flip);
    expect(error.message).toContain("the list stopped moving");
    expect(error.message).toContain('On screen: "New thread"');
  }),
);
