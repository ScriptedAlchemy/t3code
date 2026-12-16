import { type PluginRegistryItem, PluginRegistryError } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { PluginRegistrySettings } from "./PluginRegistrySettings";

const commands = vi.hoisted(() => ({ list: vi.fn(), setEnabled: vi.fn() }));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "all" },
    environments: ["unsupported", "restricted", "remote"].map((environmentId) => ({
      environmentId,
      label: environmentId,
      connection: { phase: "connected" },
      serverConfig: { pluginRegistry: environmentId !== "unsupported" },
    })),
  })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const permissionAtom = Atom.family((id: string | null) => Atom.make(id !== "restricted"));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      listPlugins: { ...actual.serverEnvironment.listPlugins, permissionAtom },
      setPluginEnabled: { ...actual.serverEnvironment.setPluginEnabled, permissionAtom },
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.listPlugins ? commands.list : commands.setEnabled) as never,
  };
});

function catalog(status: PluginRegistryItem["status"]) {
  return AsyncResult.success({
    plugins: [
      {
        pluginId: "notes",
        releaseId: "v2",
        sha256: "a".repeat(64),
        name: "Notes",
        description: "Keep notes.",
        source: "plugins.example.org",
        enabledByDefault: status === "unavailable",
        status,
      } satisfies PluginRegistryItem,
    ],
  });
}

function setup(status: PluginRegistryItem["status"]) {
  commands.list.mockReset().mockResolvedValue(catalog(status));
  commands.setEnabled.mockReset();
}

it("requires consent to install the selected release and lets the user undo a pending enable", async () => {
  setup("disabled");
  commands.setEnabled
    .mockResolvedValueOnce(catalog("pending-enable"))
    .mockResolvedValueOnce(catalog("disabled"));
  await using screen = await render(<PluginRegistrySettings />);
  expect(commands.list).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "View plugins" }).click();
  expect(commands.list).toHaveBeenCalledWith({ environmentId: "remote", input: {} });

  const toggle = screen.getByRole("switch", { name: "Notes" });
  await toggle.click();
  const consent = page.getByRole("alertdialog");
  await expect.element(consent).toHaveAccessibleDescription(/plugins\.example\.org.*remote/);
  await consent.getByRole("button", { name: "Cancel" }).click();
  expect(commands.setEnabled).not.toHaveBeenCalled();
  await expect.element(toggle).not.toBeChecked();

  await toggle.click();
  await consent.getByRole("button", { name: "Install and enable" }).click();
  const selection = { pluginId: "notes", releaseId: "v2", sha256: "a".repeat(64) };
  expect(commands.setEnabled).toHaveBeenCalledWith({
    environmentId: "remote",
    input: { ...selection, enabled: true },
  });
  await expect.element(toggle).toBeChecked();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Will enable after restart");
  await toggle.click();
  expect(commands.setEnabled).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: { ...selection, enabled: false },
  });
  await expect.element(toggle).not.toBeChecked();
});

it("rechecks consent on retry and lets a failed default plugin be disabled after refreshing a conflict", async () => {
  setup("unavailable");
  commands.setEnabled
    .mockResolvedValueOnce(AsyncResult.fail(new PluginRegistryError({ reason: "conflict" })))
    .mockResolvedValueOnce(catalog("pending-disable"));
  await using screen = await render(<PluginRegistrySettings />);
  await screen.getByRole("button", { name: "View plugins" }).click();
  const toggle = screen.getByRole("switch", { name: "Notes" });
  await expect.element(toggle).toBeChecked();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(commands.setEnabled).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Install and enable" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("The plugin list changed. Refresh it before trying again.");
  await expect.element(toggle).toBeDisabled();
  await screen.getByRole("button", { name: "Refresh" }).click();
  await toggle.click();
  expect(commands.setEnabled).toHaveBeenLastCalledWith({
    environmentId: "remote",
    input: { pluginId: "notes", releaseId: "v2", sha256: "a".repeat(64), enabled: false },
  });
  await expect.element(toggle).not.toBeChecked();
});
