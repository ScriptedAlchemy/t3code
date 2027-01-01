import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import { act, render } from "../../../test/render";
import { installUiComposition } from "../../federation/uiComposition";
import { SidebarProvider } from "../ui/sidebar";
import { SettingsSidebarNav } from "./SettingsSidebarNav";
import { filterAvailableSettingsSearchItems, type SettingsSearchItem } from "./settingsSearch";
import { pressKeys } from "../../../test/browserActions";
import { within } from "@testing-library/dom";

const THEME_ITEM: SettingsSearchItem = { id: "theme", title: "Theme", to: "/settings/appearance" };
const settingsSearch = rs.hoisted(() => ({
  items: [] as ReadonlyArray<SettingsSearchItem>,
  machine: "mac",
  plugins: [] as ReadonlyArray<ServerFeaturePlugin>,
}));

function setup(items: ReadonlyArray<SettingsSearchItem> = [THEME_ITEM]) {
  settingsSearch.items = items;
  settingsSearch.machine = "mac";
  settingsSearch.plugins = [];
}

rs.mock("./useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => settingsSearch.items,
  useHasSecretProvidersEnvironment: () => false,
}));
rs.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => ({
    environment: {
      environmentId: settingsSearch.machine,
      connection: { phase: "connected" },
      serverConfig: {
        environment: {
          environmentId: settingsSearch.machine,
          capabilities: { pluginCatalog: settingsSearch.machine !== "legacy" },
        },
        featurePlugins: settingsSearch.plugins,
      },
    },
  }),
}));
rs.mock("./pluginCatalog", () => ({
  usePluginSearchEntries: (machine: string | null) =>
    machine === "mac"
      ? [
          {
            pluginId: "example/guide",
            title: "Guide",
            terms: [],
            installed: true,
          },
          {
            pluginId: "example/mac-controls",
            title: "Mac controls",
            terms: ["computer use"],
            installed: false,
          },
        ]
      : [],
}));
rs.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

it("shows a loaded settings page only on the machine running its release", async () => {
  setup();
  const preferences = {
    kind: "settings.page",
    localId: "preferences",
    title: "Guide preferences",
    order: 0,
  } as const;
  const release = {
    format: 1,
    pluginId: "example/guide",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [preferences],
    artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
  } as const;
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: {
      ...release,
      target: "web",
      contributions: [{ ...preferences, Component: () => null }],
    },
  });
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  const active = {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: featureHostCompatibility.hostApiVersion,
    available: true,
    generation: "active",
    operations: [],
  };
  settingsSearch.plugins = [active];
  const sidebar = () => (
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>
  );
  await using screen = await render(sidebar(), { router: "/settings/general" });
  await page.getByRole("button", { name: "Search settings" }).click();
  await page.getByRole("combobox", { name: "Search settings" }).fill("Guide preferences");
  const result = page.getByRole("option", { name: /Guide preferences/ });
  await expect.element(result).toBeVisible();
  for (const [machine, plugins, visible] of [
    ["remote", [active], false],
    ["remote", [], false],
    ["remote", [{ ...active, releaseId: "v2" }], false],
    ["remote", [{ ...active, available: false }], false],
    ["legacy", [], false],
    ["legacy", [active], true],
    ["mac", [active], true],
  ] as const) {
    settingsSearch.machine = machine;
    settingsSearch.plugins = plugins;
    await screen.rerender(sidebar());
    if (visible) await expect.element(result).toBeVisible();
    else await expect.element(result).not.toBeAttached();
  }
});

it("ignores composing keys in the search", async () => {
  setup();
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme/ })).toBeVisible();

  for (const composition of [
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowUp", isComposing: true, keyCode: 38 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() =>
      within(document.body).getByRole("combobox", { name: "Search settings" }).dispatchEvent(event),
    );
    expect(event.defaultPrevented, JSON.stringify(composition)).toBe(false);
    expect(screen.router?.state.location.pathname).toBe("/settings/general");
    await expect.element(search).toHaveValue("theme");
  }

  await pressKeys("{Enter}");
  await rs.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await expect.element(search).toHaveValue("");
});

it("keeps the query after opening a result on a wide layout and clears it when narrowed", async () => {
  const accent: SettingsSearchItem = {
    id: "theme-accent",
    title: "Theme accent",
    to: "/settings/general",
  };
  setup([THEME_ITEM, accent]);
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  const search = page.getByRole("combobox", { name: "Search settings" });
  await search.fill("theme");

  await page.getByRole("option", { name: /^Theme\s*Appearance/ }).click();
  await rs.waitFor(() => expect(screen.router?.state.location.hash).toBe("theme"));
  expect(screen.router?.state.location.pathname).toBe("/settings/appearance");
  await expect.element(search).toHaveValue("theme");

  await page.getByRole("option", { name: /Theme accent/ }).click();
  await rs.waitFor(() => expect(screen.router?.state.location.hash).toBe("theme-accent"));
  expect(screen.router?.state.location.pathname).toBe("/settings/general");
  await expect.element(search).toHaveValue("theme");

  await search.click();
  await pressKeys("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).not.toBeAttached();

  let documentEscapes = 0;
  const countEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") documentEscapes += 1;
  };
  document.addEventListener("keydown", countEscape);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", countEscape),
  };
  await search.fill("theme");
  await pressKeys("{Tab}");
  await expect.element(page.getByRole("button", { name: "Clear settings search" })).toBeFocused();
  await pressKeys("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(search).toBeFocused();
  expect(documentEscapes).toBe(0);

  await search.fill("theme");
  await page.getByRole("option", { name: /Theme accent/ }).click();
  await page.viewport(640, 800);
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).not.toBeAttached();
  await expect.element(page.getByRole("button", { name: "Appearance" })).toBeAttached();
  await page.getByRole("button", { name: "Search settings" }).click();
  await search.fill("theme");
  await expect.element(page.getByRole("option", { name: /Theme accent/ })).toBeVisible();
});

it("navigates from a section label in the compact search overlay and closes on blank space or Escape", async () => {
  setup();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(640, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await page.getByRole("button", { name: "Search settings" }).click();
  await expect.element(page.getByRole("combobox", { name: "Search settings" })).toBeFocused();

  await page.getByText("Appearance").click();
  await rs.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/settings/appearance"),
  );
  await expect.element(page.getByRole("button", { name: "Search settings" })).toBeVisible();

  await page.getByRole("button", { name: "Search settings" }).click();
  await page.getByRole("heading", { name: "Agents" }).click();
  await expect.element(page.getByRole("button", { name: "Search settings" })).toBeVisible();

  let documentEscapes = 0;
  const countEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") documentEscapes += 1;
  };
  document.addEventListener("keydown", countEscape);
  using _listener = {
    [Symbol.dispose]: () => document.removeEventListener("keydown", countEscape),
  };
  const searchButton = page.getByRole("button", { name: "Search settings" });
  const search = page.getByRole("combobox", { name: "Search settings" });
  await searchButton.click();
  await search.fill("theme");
  await pressKeys("{Escape}");
  await expect.element(search).toHaveValue("");
  await pressKeys("{Escape}");
  await expect.element(searchButton).toBeFocused();
  expect(documentEscapes).toBe(0);

  await page.viewport(1280, 800);
  await search.click();
  await pressKeys("{Escape}");
  expect(documentEscapes).toBe(1);
});

it("finds Plugins by its old names and opens a catalog listing on its machine", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1280, 800);
  const mac = EnvironmentId.make("mac");
  setup(
    filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hasPlugins: true,
      tools: new Map([["native-input-access", [mac]]]),
    }),
  );
  await using screen = await render(
    <SidebarProvider defaultOpen>
      <SettingsSidebarNav pathname="/settings/general" />
    </SidebarProvider>,
    { router: "/settings/general" },
  );
  await expect.element(page.getByRole("button", { name: "Tools", exact: true })).not.toBeAttached();
  await page.getByRole("button", { name: "Plugins", exact: true }).click();
  await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/plugins"));
  const search = page.getByRole("combobox", { name: "Search settings" });
  for (const [query, name, pathname] of [
    ["computer use", /Mac controls/, "/settings/plugins/example/mac-controls"],
    ["feature companions", /^Plugins/, "/settings/plugins"],
    ["extensions", /^Plugins/, "/settings/plugins"],
  ] as const) {
    await search.fill(query);
    await page.getByRole("option", { name }).click();
    await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe(pathname));
    if (query === "computer use") {
      expect(screen.router?.state.location.hash).toBe("plugin-summary");
      expect(screen.router?.state.location.search).toMatchObject({ machine: mac });
    }
  }
});
