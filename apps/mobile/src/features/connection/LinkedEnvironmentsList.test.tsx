import * as navigationCore from "@react-navigation/core";
import { RegistryContext } from "@effect/atom-react";
import {
  NavigationContext,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";
import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";

// Each listing probes every linked machine, so the test counts the fetches it starts and cuts.
const fetches = rs.hoisted(() => ({
  started: 0,
  interrupted: 0,
  gate: Promise.resolve(),
  open: () => {},
  links: [] as PeerLinkSummary[],
  error: null as string | null,
}));
const mocks = rs.hoisted(() => ({
  canUnlink: true,
  confirm: rs.fn<(request: ConfirmDialogRequest) => void>(),
  alert: rs.fn<typeof import("../../components/ui/Dialog").alert>(),
  unlink: rs.fn(),
}));

// Use the shipped focus hook without importing the React Native view layer.
rs.mock("@react-navigation/native", () => ({
  NavigationContext: navigationCore.NavigationContext,
  useFocusEffect: navigationCore.useFocusEffect,
}));
const appState = rs.hoisted(() => ({ listeners: new Set<(state: string) => void>() }));

rs.mock("react-native", () => ({
  StyleSheet: { hairlineWidth: 1 },
  AppState: {
    addEventListener: (_event: "change", listener: (state: string) => void) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    },
  },
  View: ({ children }: { children?: ReactNode }) => children,
}));
rs.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: effectReactivity.Atom.make({ entries: new Map() }) },
}));
rs.mock("../threads/LinkRequestCard", () => ({ LINK_SYMBOL: "link", accessLabel: () => "Ask" }));
rs.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
rs.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    description,
    disabled,
    onPress,
  }: {
    label: string;
    description?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
      {description}
    </button>
  ),
}));
rs.mock("../../components/ui/Dialog", () => ({ confirm: mocks.confirm, alert: mocks.alert }));
rs.mock("@legendapp/list/react-native", () => ({
  LegendList: <Item,>({
    data,
    renderItem,
    keyExtractor,
  }: {
    data: readonly Item[];
    keyExtractor: (item: Item) => string;
    renderItem: (props: { item: Item; index: number }) => ReactNode;
  }) =>
    data.map((item, index) => <div key={keyExtractor(item)}>{renderItem({ item, index })}</div>),
}));
rs.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
rs.mock("../../components/ui/ListSection", () => ({ LIST_SECTION_RADIUS: 12 }));
rs.mock("../../components/ui/ScreenScrollView", () => ({ useScreenScrollBottomInset: () => 0 }));
rs.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
rs.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
rs.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { peerLinks: true } },
  }),
}));
rs.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.unlink }));
rs.mock("../../state/peerLinks", () => {
  const { Atom } = effectReactivity;
  const EffectModule = effectEffect;
  const { TaggedError } = effectData;
  class ListFailed extends TaggedError("ListFailed")<{ readonly message: string }> {}
  // Waits for the gate, as a list waits on its slowest linked machine.
  const list = Atom.make(
    EffectModule.gen(function* () {
      fetches.started += 1;
      yield* EffectModule.promise(() => fetches.gate);
      if (fetches.error !== null) return yield* new ListFailed({ message: fetches.error });
      return { links: fetches.links };
    }).pipe(
      EffectModule.onInterrupt(() =>
        EffectModule.sync(() => {
          fetches.interrupted += 1;
        }),
      ),
    ),
  );
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    peerLinkEnvironment: {
      list: () => list,
      link: { permissionAtom: () => denied },
      unlink: { permissionAtom: () => (mocks.canUnlink ? allowed : denied) },
    },
  };
});

import { LinkedEnvironmentsList } from "./LinkedEnvironmentsList";
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as effectEffect from "effect/Effect" with { rstest: "importActual" };
import * as effectData from "effect/Data" with { rstest: "importActual" };

function createNavigation() {
  const listeners = { focus: new Set<() => void>(), blur: new Set<() => void>() };
  let focused = true;
  return {
    value: {
      isFocused: () => focused,
      addListener: (event: keyof typeof listeners, listener: () => void) => {
        listeners[event].add(listener);
        return () => listeners[event].delete(listener);
      },
    } as unknown as NavigationProp<ParamListBase>,
    focus(next: boolean) {
      focused = next;
      act(() => {
        for (const listener of listeners[next ? "focus" : "blur"]) listener();
      });
    },
  };
}

function setup(
  options: {
    readonly links?: PeerLinkSummary[];
    readonly error?: string;
    readonly canUnlink?: boolean;
  } = {},
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fetches.started = 0;
  fetches.interrupted = 0;
  fetches.links = options.links ?? [];
  fetches.error = options.error ?? null;
  fetches.gate = new Promise((resolve) => {
    fetches.open = resolve;
  });
  mocks.canUnlink = options.canUnlink ?? true;
  mocks.confirm.mockReset();
  mocks.alert.mockReset();
  mocks.unlink.mockReset();
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  const navigation = createNavigation();
  act(() =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <NavigationContext.Provider value={navigation.value}>
          <LinkedEnvironmentsList
            environmentId={EnvironmentId.make("mac")}
            environmentLabel="Mac"
            onLink={rs.fn()}
          />
        </NavigationContext.Provider>
      </RegistryContext.Provider>,
    ),
  );
  return {
    container,
    focus: navigation.focus,
    moveApp: (state: "active" | "background") =>
      act(() => {
        for (const listener of appState.listeners) listener(state);
      }),
    settle: () =>
      act(async () => {
        fetches.open();
        await fetches.gate;
      }),
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

const buildMachineLink: PeerLinkSummary = {
  environmentId: EnvironmentId.make("destination"),
  label: "Build machine",
  urls: ["https://build.example.com"],
  access: "approval-required",
  linkedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
  expiresAt: DateTime.makeUnsafe("2099-10-01T00:00:00Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
};

it("asks again on focus only once the list it is waiting for has answered", async () => {
  using screen = setup();
  // The first focus comes while the first fetch runs, which must not be cut and restarted.
  expect(fetches).toMatchObject({ started: 1, interrupted: 0 });
  screen.focus(false);
  screen.focus(true);
  expect(fetches).toMatchObject({ started: 1, interrupted: 0 });

  await screen.settle();
  screen.focus(false);
  screen.focus(true);
  expect(fetches).toMatchObject({ started: 2, interrupted: 0 });
});

it("asks again when the app comes back to the front on this screen", async () => {
  using screen = setup();
  await screen.settle();
  expect(fetches).toMatchObject({ started: 1, interrupted: 0 });
  fetches.gate = new Promise((resolve) => {
    fetches.open = resolve;
  });

  screen.moveApp("background");
  screen.moveApp("active");
  expect(fetches).toMatchObject({ started: 2, interrupted: 0 });

  // Coming back while that answer is still out must not cut it and start again.
  screen.moveApp("background");
  screen.moveApp("active");
  expect(fetches).toMatchObject({ started: 2, interrupted: 0 });
});

it("lets mobile users forget an agent link only after confirmation and with destination-scoped permissions", async () => {
  {
    using screen = setup({ links: [buildMachineLink] });
    await screen.settle();
    const forget = screen.container.querySelector<HTMLButtonElement>("button");
    expect(forget).not.toBeNull();
    act(() => forget!.click());
    expect(mocks.unlink).not.toHaveBeenCalled();
    const action = mocks.alert.mock.lastCall?.[2]?.find((button) => button.text === "Forget");
    expect(action).toBeDefined();
    act(() => action?.onPress?.());
    expect(mocks.confirm.mock.lastCall?.[0].title).toContain("Build machine");
    expect(mocks.unlink).not.toHaveBeenCalled();

    let resolve!: (value: ReturnType<typeof AsyncResult.success>) => void;
    mocks.unlink.mockReturnValueOnce(
      new Promise((finish) => {
        resolve = finish;
      }),
    );
    act(() => mocks.confirm.mock.lastCall![0].onConfirm());
    expect(forget!.disabled).toBe(true);
    expect(mocks.unlink).toHaveBeenCalledWith({
      environmentId: "mac",
      input: { environmentId: "destination" },
    });
    await act(async () => resolve(AsyncResult.success({ removed: true })));
    expect(forget!.disabled).toBe(false);
    expect(mocks.alert.mock.lastCall?.[1]).toContain("Revoke");
  }

  using readOnly = setup({ links: [buildMachineLink], canUnlink: false });
  await readOnly.settle();
  expect(readOnly.container.textContent).toContain("Build machine");
  act(() => readOnly.container.querySelector("button")!.click());
  expect(mocks.alert.mock.lastCall?.[2]?.some((button) => button.text === "Forget")).toBe(false);
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("keeps a failed link read visible and lets the user retry", async () => {
  const error = "The environment is reconnecting.";
  using screen = setup({ error });
  await screen.settle();
  expect(screen.container.textContent).toContain(error);
  const retry = screen.container.querySelector<HTMLButtonElement>("button");
  expect(retry).not.toBeNull();
  act(() => retry!.click());
  const tryAgain = mocks.alert.mock.lastCall?.[2]?.find((button) => button.text === "Try again");
  expect(tryAgain).toBeDefined();
  act(() => tryAgain?.onPress?.());
  expect(fetches.started).toBe(2);
});
