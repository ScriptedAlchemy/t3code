import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

const state = rs.hoisted(() => ({
  config: null as unknown,
  scopes: [] as string[],
  navigate: rs.fn(),
  update: rs.fn(),
}));
rs.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate }),
}));
rs.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
rs.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
rs.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
rs.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: (props: { children?: ReactNode; problem?: string; footer?: string }) => (
    <section>
      {props.children}
      {props.problem ? <p role="alert">{props.problem}</p> : null}
      {props.footer}
    </section>
  ),
}));
rs.mock("../settings/components/SettingsRow", () => ({
  SettingsRow: (props: { label: string; value?: string; onPress: () => void }) => (
    <button onClick={props.onPress}>
      {props.label}
      {props.value}
    </button>
  ),
}));
rs.mock("../settings/components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: (props: {
    label: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={props.value}
      disabled={props.disabled}
      onClick={() => props.onValueChange(!props.value)}
    >
      {props.label}
    </button>
  ),
}));
rs.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [{ environmentId: "remote", label: "Laptop", serverConfig: state.config }],
  }),
}));
rs.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
rs.mock("../../state/session", () => ({
  useEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.includes(scope),
}));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.update }));

import { ExternalHistoryRouteScreen } from "./ExternalHistoryRouteScreen";

const configFor = (running: boolean, enabled: boolean) => ({
  environment: { capabilities: running ? { externalHistory: 1 as const } : {} },
  settings: { ...DEFAULT_SERVER_SETTINGS, externalHistory: { enabled } },
});

it("keeps the history permission and opens the plugin whether or not it is installed", async () => {
  state.scopes = [];
  state.config = configFor(true, true);
  state.navigate.mockReset();
  state.update.mockReset();
  rs.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(() =>
      root.render(<ExternalHistoryRouteScreen route={{ params: { environmentId: "remote" } }} />),
    );
  const permission = () => container.querySelector<HTMLButtonElement>('[role="switch"]');
  const alert = () => container.querySelector('[role="alert"]')?.textContent;
  const openPlugin = () =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((node) => node.textContent?.startsWith("Open the plugin on Laptop"))!
        .click(),
    );
  const plugin = ["SettingsPlugin", { environmentId: "remote", pluginId: "t3/external-history" }];
  try {
    render();
    expect(permission()!.disabled).toBe(true);
    expect(container.textContent).toContain("This connection cannot change environment settings.");
    expect(container.textContent).toContain("update T3 Code on this server");
    await openPlugin();
    expect(state.navigate.mock.calls).toEqual([plugin]);

    state.scopes = [AuthSettingsWriteScope];
    render();
    state.update.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Disk full"))));
    await act(async () => permission()!.click());
    expect(alert()).toContain("Disk full");
    state.update.mockResolvedValueOnce(AsyncResult.success(undefined));
    await act(async () => permission()!.click());
    expect(alert()).toBeUndefined();
    expect(state.update).toHaveBeenLastCalledWith({
      environmentId: "remote",
      input: { patch: { externalHistory: { enabled: false } } },
    });

    state.config = configFor(false, false);
    render();
    expect(permission()).toBeNull();
    expect(container.textContent).toContain("External history search now needs a plugin.");
    await openPlugin();
    expect(state.navigate.mock.calls).toEqual([plugin, plugin]);
  } finally {
    act(() => root.unmount());
    rs.unstubAllGlobals();
  }
});
