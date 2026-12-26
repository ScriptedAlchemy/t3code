import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";
import { RegistryContext } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type {
  ExternalHistoryRequest,
  ExternalHistoryResponse,
} from "@t3tools/contracts/externalHistory";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

const state = rs.hoisted(() => ({
  config: null as unknown,
  allowed: null as unknown,
  focused: false,
  requests: [] as ExternalHistoryRequest[],
  update: rs.fn(),
}));
rs.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
rs.mock("@react-navigation/native", () => ({
  useIsFocused: () => state.focused,
  useNavigation: () => ({ goBack: rs.fn(), navigate: rs.fn() }),
}));
rs.mock("../../components/ui/AppBar", () => ({ AppBar: () => <header>External history</header> }));
rs.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    editable,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    editable?: boolean;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      disabled={editable === false}
      onInput={(event) => onChangeText(event.currentTarget.value)}
      onChange={() => {}}
    />
  ),
}));
rs.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
rs.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
rs.mock("../../components/ui/SelectionRow", () => ({
  SelectionRow: ({ title, onPress }: { title: string; onPress: () => void }) => (
    <button onClick={onPress}>{title}</button>
  ),
}));
rs.mock("../settings/components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
rs.mock("../../state/entities", () => ({ useProject: () => null }));
rs.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => state.config,
    updateSettings: { permissionAtom: () => state.allowed },
  },
}));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.update }));
rs.mock("../../state/externalHistory", () => ({
  externalHistory: { query: ({ input }: { input: ExternalHistoryRequest }) => input },
}));
const ref = {
  sourceId: "codex-history",
  threadId: "native-thread",
  readCursor: "native-read-locator",
  digest: "a".repeat(64),
};
rs.mock("../../state/query", () => ({
  useEnvironmentQuery: (request: ExternalHistoryRequest | null) => {
    if (request === null)
      return { data: null, error: null, isPending: false, isSuccess: false, refresh: rs.fn() };
    state.requests.push(request);
    const data: ExternalHistoryResponse =
      request.operation === "sources"
        ? {
            operation: "sources",
            enabled: true,
            sources: [
              {
                id: "codex-history",
                label: "Native Codex",
                kind: "codex",
                capabilities: { cwdFilter: true, archived: true },
                status: "ready",
              },
            ],
            unsupported: [],
          }
        : request.operation === "search"
          ? {
              operation: "search",
              examinedItems: 20,
              matches: request.cursor
                ? [
                    {
                      ref,
                      threadTitle: "Compiler investigation",
                      itemId: "tool-output",
                      role: "tool",
                      excerpt: "First exact page",
                      textOffset: 0,
                      totalChars: 33,
                    },
                  ]
                : [],
              nextCursor: request.cursor ? null : "more-native-history",
            }
          : {
              operation: "read",
              ref,
              threadTitle: "Compiler investigation",
              role: "tool",
              text: request.textOffset ? "Second exact page" : "First exact page",
              textOffset: request.textOffset ?? 0,
              totalChars: 33,
              nextTextOffset: request.textOffset ? null : 16,
            };
    return { data, error: null, isPending: false, isSuccess: true, refresh: rs.fn() };
  },
}));

import { ExternalHistoryRouteScreen } from "./ExternalHistoryRouteScreen";

const configFor = (supported: boolean, enabled = true) => ({
  environment: { capabilities: supported ? { externalHistory: 1 as const } : {} },
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    externalHistory: { enabled },
  },
});

it("keeps remote history read-only without settings permission and stops reads when hidden, disabled or unsupported", async () => {
  const registry = AtomRegistry.make();
  const config = Atom.make(configFor(true));
  state.config = config;
  state.allowed = Atom.make(false);
  state.focused = false;
  state.requests = [];
  state.update.mockReset();
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <ExternalHistoryRouteScreen
            route={{ params: { environmentId: "remote", currentProjectPath: "/remote/project" } }}
          />
        </RegistryContext.Provider>,
      ),
    );
  const button = (label: string) => {
    const value = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === label,
    );
    if (!value) throw new Error("Missing button: " + label);
    return value;
  };
  const click = (label: string) => act(async () => button(label).click());
  try {
    render();
    expect(state.requests).toEqual([]);
    state.focused = true;
    act(() => registry.set(config, configFor(false)));
    expect(state.requests).toEqual([]);
    expect(container.textContent).toContain("Update this server");
    act(() => registry.set(config, configFor(true)));
    expect(button("Allow external history search").disabled).toBe(true);
    const input = container.querySelector<HTMLInputElement>(
      '[aria-label="Search external history"]',
    )!;
    await act(async () => {
      input.value = "exact";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("This project");
    await click("Search");
    expect(container.textContent).toContain("Compiler investigation");
    expect(state.requests).toContainEqual({
      operation: "search",
      sourceId: ref.sourceId,
      query: "exact",
      filterCwd: "/remote/project",
      includeArchived: false,
      cursor: "more-native-history",
    });
    await click("Open source");
    expect(container.textContent).toContain("First exact page");
    await click("More source text");
    expect(container.textContent).toContain("Second exact page");
    expect(container.textContent).not.toContain("First exact page");
    await click("Search");
    expect(container.textContent).toContain("Compiler investigation");
    expect(container.textContent).not.toContain("Second exact page");
    expect(state.update).not.toHaveBeenCalled();
    act(() => registry.set(config, configFor(true, false)));
    expect(container.textContent).toContain("External history search is off");
    const readsBeforeDisable = state.requests.length;
    render();
    expect(state.requests).toHaveLength(readsBeforeDisable);
    state.focused = false;
    act(() => registry.set(config, configFor(true)));
    render();
    expect(state.requests).toHaveLength(readsBeforeDisable);
  } finally {
    act(() => root.unmount());
    registry.dispose();
    rs.unstubAllGlobals();
  }
});
