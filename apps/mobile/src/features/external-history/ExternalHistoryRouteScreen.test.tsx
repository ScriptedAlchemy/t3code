import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  externalHistoryPluginNotice,
  externalHistoryUpdateNotice,
} from "@t3tools/client-runtime/externalHistory";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

const state = rs.hoisted(() => ({
  config: null as unknown,
  scopes: [] as string[],
  allowed: true,
  /** Stands in for the update command's permission atom, which the screen reads each render. */
  permission: {},
  /** Stands in for the environment's settings atom, which a save reads when it sends. */
  configAtom: {},
  /** The switch's latest change handler, kept so a test can call one an older render made. */
  change: null as ((value: boolean) => void) | null,
  navigate: rs.fn(),
  selectOnly: rs.fn(),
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
      ref={() => {
        state.change = props.onValueChange;
      }}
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
rs.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === state.permission ? state.allowed : undefined),
}));
rs.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => state.configAtom,
    updateSettings: { permissionAtom: () => state.permission },
  },
}));
rs.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) =>
      atom === state.permission ? state.allowed : atom === state.configAtom ? state.config : null,
  },
}));
rs.mock("../../state/session", () => ({
  useEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.includes(scope),
  readEnvironmentScope: (_environmentId: string, scope: string) => state.scopes.includes(scope),
}));
rs.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.update }));
rs.mock("../settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({ selectOnly: state.selectOnly }),
}));

import { ExternalHistoryRouteScreen } from "./ExternalHistoryRouteScreen";

const configFor = (running: boolean, enabled: boolean, lockedSettings?: string[]) => ({
  environment: { capabilities: running ? { externalHistory: 1 as const } : {} },
  settings: { ...DEFAULT_SERVER_SETTINGS, externalHistory: { enabled } },
  ...(lockedSettings ? { managedPolicy: { organization: "Acme", lockedSettings } } : {}),
});

it("keeps the history permission and opens the environment's catalog if the plugin is missing", async () => {
  state.scopes = [];
  state.config = configFor(true, true);
  state.navigate.mockReset();
  state.selectOnly.mockReset();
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
  const open = (label: string) => {
    const row = container.querySelector<HTMLButtonElement>('button:not([role="switch"])');
    expect(row?.textContent).toContain(label);
    return act(async () => row!.click());
  };
  const plugin = ["SettingsPlugin", { environmentId: "remote", pluginId: "t3/external-history" }];
  try {
    render();
    expect(permission()!.disabled).toBe(true);
    expect(container.textContent).toContain("This connection cannot change environment settings.");
    expect(container.textContent).toContain(externalHistoryUpdateNotice);
    await open("Open the plugin on Laptop");
    expect(state.navigate.mock.calls).toEqual([plugin]);
    expect(state.selectOnly).not.toHaveBeenCalled();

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

    // A change kept from that allowed render checks again when it is sent: a policy, a revoked
    // command or scope, or settings that are gone all stop it without a new render.
    const sent = state.update.mock.calls.length;
    const kept = state.change!;
    const allowedConfig = state.config;
    const revocations = [
      () => (state.config = configFor(true, true, ["externalHistory"])),
      () => (state.allowed = false),
      () => (state.scopes = []),
      () => (state.config = null),
    ];
    for (const revoke of revocations) {
      revoke();
      await act(async () => kept(true));
      state.config = allowedConfig;
      state.allowed = true;
      state.scopes = [AuthSettingsWriteScope];
    }
    expect(state.update.mock.calls.length).toBe(sent);
    state.update.mockResolvedValueOnce(AsyncResult.success(undefined));
    await act(async () => kept(true));
    expect(state.update.mock.calls.length).toBe(sent + 1);
    expect(state.update).toHaveBeenLastCalledWith({
      environmentId: "remote",
      input: { patch: { externalHistory: { enabled: true } } },
    });

    // The rendered switch says why it is locked.
    state.config = configFor(true, true, ["externalHistory"]);
    render();
    expect(permission()!.disabled).toBe(true);
    expect(container.textContent).toContain("Managed by Acme.");
    state.config = configFor(true, true);
    state.allowed = false;
    render();
    expect(permission()!.disabled).toBe(true);
    expect(container.textContent).toContain("This connection cannot change environment settings.");
    state.allowed = true;

    state.config = configFor(false, false);
    render();
    expect(permission()).toBeNull();
    expect(container.textContent).toContain(externalHistoryPluginNotice);
    await open("Plugins");
    expect(state.selectOnly).toHaveBeenCalledWith("remote");
    expect(state.navigate.mock.calls).toEqual([plugin, ["SettingsPlugins"]]);
  } finally {
    act(() => root.unmount());
    rs.unstubAllGlobals();
  }
});
