import { act, render, type Screen } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, type StorageCleanupReport } from "@t3tools/contracts/settings";
import { type ReactNode } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";

const state = rs.hoisted(() => ({
  settings: {} as typeof DEFAULT_SERVER_SETTINGS,
  targets: [] as Array<{ environmentId: string; settings: typeof DEFAULT_SERVER_SETTINGS }>,
  run: rs.fn(),
  update: rs.fn(),
  report: null as StorageCleanupReport | null,
}));

rs.mock(import("../../state/server"), () => {
  const actual = rs.requireActual<typeof import("../../state/server")>("../../state/server");
  const { Atom } = rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const report = Atom.make(() => ({ _tag: "Success", value: state.report, waiting: false }));
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      storageCleanupReport: (() => report) as never,
      runStorageCleanup: {
        ...actual.serverEnvironment.runStorageCleanup,
        permissionAtom: () => allowed,
      },
    },
  };
});
rs.mock(import("../../state/use-atom-command"), () => ({
  ...rs.requireActual<typeof import("../../state/use-atom-command")>(
    "../../state/use-atom-command",
  ),
  useAtomCommand: (() => state.run) as never,
}));
rs.mock(import("./SettingsScopeContext"), () => ({
  ...rs.requireActual<typeof import("./SettingsScopeContext")>("./SettingsScopeContext"),
  useSettingsScope: (() => {
    const environments = state.targets.map(({ environmentId, settings }) => ({
      environmentId,
      label: environmentId,
      serverConfig: {
        settings,
        environment: {
          capabilities: {
            storageCleanup: true,
            storageCleanupRun: true,
            settledWorktreeCleanup: true,
          },
        },
      },
    }));
    return {
      scope: { kind: "all", environmentIds: environments.map((entry) => entry.environmentId) },
      environment: environments.length === 1 ? environments[0]! : null,
      environments,
      connectedEnvironments: environments,
      targets: state.targets,
      target: null,
    };
  }) as never,
}));
rs.mock(import("./useScopedSettings"), () => ({
  ...rs.requireActual<typeof import("./useScopedSettings")>("./useScopedSettings"),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => true,
  useUpdateScopedSettings: () => state.update,
  useClearScopedSettings: () => rs.fn(),
}));
rs.mock(import("./settingsLayout"), () => ({
  ...rs.requireActual<typeof import("./settingsLayout")>("./settingsLayout"),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({ title, description, status, control, children }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status && (
        <div
          data-testid={`${title === "Delete old browser artifacts" ? "artifact" : "logs"}-retention-status`}
        >
          {status}
        </div>
      )}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (() => null) as never,
}));
rs.mock(import("../ui/toast"), () => {
  const actual = {
    ToastProvider: actualToastProvider,
    toastManager: actualToastManager,
    AnchoredToastProvider: actualAnchoredToastProvider,
    anchoredToastManager: actualAnchoredToastManager,
    stackedThreadToast: actualStackedThreadToast,
  };
  return { ...actual, toastManager: { ...actual.toastManager, add: rs.fn() } };
});

rs.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

import { AppRouteModal } from "../AppRouteModal";
import { StorageCleanupSections } from "./StorageSettings";

import {
  ToastProvider as actualToastProvider,
  toastManager as actualToastManager,
  AnchoredToastProvider as actualAnchoredToastProvider,
  anchoredToastManager as actualAnchoredToastManager,
  stackedThreadToast as actualStackedThreadToast,
} from "../ui/toast" with { rstest: "importActual" };
import { asLocator, pressKeys } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

function setup() {
  state.settings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: {
      worktreeKeepWhen: "uncommitted-changes",
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    },
    projectSettingsOverrides: {},
  };
  state.targets = ["env-a", "env-b"].map((environmentId) => ({
    environmentId,
    settings: state.settings,
  }));
  state.report = null;
  state.run.mockReset();
  state.update.mockReset();
}

const panel = () => (
  <RegistryProvider>
    <StorageCleanupSections />
  </RegistryProvider>
);

const rule = "Delete old browser artifacts";
const ruleSwitch = (screen: Screen) => screen.getByRole("switch", { name: rule });
const daysInput = (screen: Screen) => screen.getByLabel(`${rule} in days`);
const saves = () => state.update.mock.calls.map(([patch]) => patch.storageCleanup);
const withSavedAge = (days: number) => {
  state.settings = {
    ...state.settings,
    storageCleanup: { ...state.settings.storageCleanup, browserArtifactsAfterDays: days },
  };
};

it("saves a newly enabled retention rule only once its age is committed", async () => {
  setup();
  await using screen = await render(panel());
  await asLocator(ruleSwitch(screen)).click();
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(ruleSwitch(screen)).toBeChecked();
  await expect.element(daysInput(screen)).toBeFocused();

  await asLocator(daysInput(screen)).fill("30");
  await pressKeys("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 30 }]);
  await expect.element(daysInput(screen)).toBeFocused();
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("saves an untouched first age when focus leaves the row, not when the window loses focus", async () => {
  setup();
  await using screen = await render(panel());
  await asLocator(ruleSwitch(screen)).click();
  await expect.element(daysInput(screen)).toBeFocused();

  // The browser sends this while the field stays the document's active element.
  await act(() =>
    document.activeElement!.dispatchEvent(new FocusEvent("focusout", { bubbles: true })),
  );
  await expect.element(ruleSwitch(screen)).toBeChecked();
  expect(state.update).not.toHaveBeenCalled();

  await asLocator(screen.getByRole("heading", { name: rule })).click();
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 8 }]);
  await expect.element(ruleSwitch(screen)).toBeChecked();
});

it("discards an unsaved edit to a saved retention age on Escape without closing Settings", async () => {
  setup();
  withSavedAge(30);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabel(`${rule} in days`);
  await expect.element(settings).toBeFocused();

  for (const edit of ["1", "", "+"]) {
    await asLocator(input).fill(edit);
    await pressKeys("{Escape}");
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue("30");
    await expect.element(input).toBeFocused();
    expect(state.update).not.toHaveBeenCalled();
  }

  await pressKeys("5");
  await expect.element(input).toHaveValue("5");
  await pressKeys("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue("30");
  await expect.element(input).toBeFocused();
  expect(state.update).not.toHaveBeenCalled();

  const paste = (text: string) =>
    act(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      within(document.body)
        .getByLabelText(`${rule} in days`, { exact: false })
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
    });

  await paste("1");
  await expect.element(input).toHaveValue("1");
  await pressKeys("{Escape}");
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(input).toHaveValue("30");
  await expect.element(input).toBeFocused();
  expect(state.update).not.toHaveBeenCalled();

  await paste("+");
  await expect.element(input).toHaveValue("30");
  await pressKeys("{Escape}");
  await expect.element(settings).not.toBeAttached();
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps Settings and the typed age open on an IME Escape", async () => {
  setup();
  withSavedAge(30);
  await using _screen = await render(
    <RegistryProvider>
      <AppRouteModal label="Settings">
        <StorageCleanupSections />
      </AppRouteModal>
    </RegistryProvider>,
    { router: "/settings/storage" },
  );
  const settings = page.getByRole("dialog", { name: "Settings" });
  const input = page.getByLabel(`${rule} in days`);
  await asLocator(input).fill("5");

  for (const composition of [
    { isComposing: true, keyCode: 27 },
    { isComposing: false, keyCode: 229 },
  ]) {
    await act(() =>
      within(document.body)
        .getByLabelText(`${rule} in days`, { exact: false })
        .dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            ...composition,
            bubbles: true,
            cancelable: true,
          }),
        ),
    );
    await expect.element(settings).toHaveAttribute("data-open");
    await expect.element(input).toHaveValue("5");
  }
  expect(state.update).not.toHaveBeenCalled();
});

it("saves a stepped first age only once it is committed", async () => {
  setup();
  await using screen = await render(panel());
  await asLocator(ruleSwitch(screen)).click();
  await screen.getByRole("button", { name: `Increase ${rule}` }).click();
  await pressKeys("{ArrowUp}");
  await expect.element(daysInput(screen)).toHaveValue("10");
  expect(state.update).not.toHaveBeenCalled();
  await pressKeys("{Enter}");
  expect(saves()).toEqual([{ browserArtifactsAfterDays: 10 }]);
});
