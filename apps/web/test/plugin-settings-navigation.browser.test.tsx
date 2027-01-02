import { createMemoryHistory } from "@tanstack/react-router";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";
import type { PluginOperationInput, ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  PluginSwitch,
  PluginGenerationModelPicker,
  type PluginPageProps,
  type PluginPageScope,
  type PluginSearch,
} from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { threadContextPagesRelease } from "@t3tools/plugin-thread-context/release";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import "~/components/ChatView";

import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { getRouter } from "~/router";
import { environmentProjects } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  makeServerConfig,
  publishFeaturePlugins,
  publishServerConfig,
  threadWithHistory,
} from "./fakeEnvironment";
import { createTestFederationHost } from "./federationHost";
import { pressKeys } from "./browserActions";
import { act, render } from "./render";
import { useCommandPaletteSettingsItems } from "~/components/CommandPaletteSettingsItems";
import { usePluginPaletteItems } from "~/components/plugins/usePluginPaletteItems";
import { pluginPageLink } from "~/components/plugins/pluginPageNavigation";
import { pluginSettingsPageLink } from "~/components/plugins/pluginPageSettings";

const offeredModels = [
  { value: "", label: "Choose a model" },
  {
    value: "offer-17",
    label: "GPT-5.4",
    generationModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  },
  {
    value: "offer-42",
    label: "GPT-5.5",
    generationModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
  },
] as const;

const guide = {
  kind: "navigation.page",
  localId: "guide",
  title: "Draft guide",
  order: 0,
} as const;
const preferences = {
  kind: "settings.page",
  localId: "preferences",
  title: "Draft guide preferences",
  order: 1,
  fields: [
    {
      id: "example",
      kind: "boolean",
      label: "Show draft example",
      scopes: ["environment", "project"],
      default: false,
    },
  ],
} as const;
const find = { kind: "search.source", localId: "find", order: 2 } as const;
const guideRelease = {
  format: 1,
  pluginId: "example/guide",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [guide, preferences, find],
  artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
} as const;
const other = { kind: "navigation.page", localId: "other", title: "Other page", order: 0 } as const;
const otherRelease = {
  ...guideRelease,
  pluginId: "example/other",
  contributions: [other],
} as const;
const tuning = {
  kind: "settings.page",
  localId: "tuning",
  title: "Only tuning",
  order: 0,
  fields: [{ id: "level", kind: "number", label: "Level", scopes: ["project"], default: 1 }],
} as const;
const settingsOnlyRelease = {
  ...guideRelease,
  pluginId: "example/settings-only",
  contributions: [tuning, find],
} as const;

const guideId = `${guideRelease.pluginId}/${guide.localId}`;
const preferencesId = `${guideRelease.pluginId}/${preferences.localId}`;
const otherId = `${otherRelease.pluginId}/${other.localId}`;
const tuningId = `${settingsOnlyRelease.pluginId}/${tuning.localId}`;
const thread = threadWithHistory("guide-thread", 1);
const exampleKey = JSON.stringify([preferencesId, "example", PROJECT_ID]);
const keys = ["decision:1:first", "decision:2:second"] as const;

const featurePlugin = (release: { pluginId: string; releaseId: string }) => ({
  pluginId: release.pluginId,
  releaseId: release.releaseId,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  generation: "active",
  available: true,
  operations: [],
});

// Three results for the settings page and one for the navigation page, each with its own key.
const hits: PluginSearch = async () => ({
  results: [
    { id: "plain", title: "Plain hit", pageId: preferencesId },
    {
      id: "first",
      title: "First keyed hit",
      destination: { pageId: preferencesId, resultKey: keys[0] },
    },
    {
      id: "second",
      title: "Second keyed hit",
      destination: { pageId: preferencesId, resultKey: keys[1] },
    },
    { id: "guide", title: "Guide hit", destination: { pageId: guideId, resultKey: keys[0] } },
  ],
});
const tuningHits: PluginSearch = async () => ({
  results: [
    { id: "plain", title: "Tuning hit", pageId: tuningId },
    {
      id: "keyed",
      title: "Keyed tuning hit",
      destination: { pageId: tuningId, resultKey: keys[1] },
    },
  ],
});

async function mountHost(
  stack: AsyncDisposableStack,
  featurePlugins: readonly ServerFeaturePlugin[],
) {
  stack.use(installFakeEnvironment([thread], { featurePlugins }));
  const patches: ServerSettingsPatch[] = [];
  stack.use(
    answerRpc(WS_METHODS.serverUpdateSettings, ({ patch }: { patch: ServerSettingsPatch }) => {
      patches.push(patch);
      const settings = appAtomRegistry.get(
        serverEnvironment.configValueAtom(ENVIRONMENT_ID),
      )!.settings;
      return Effect.succeed(applyServerSettingsPatch(settings, patch));
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1360, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const screen = stack.use(
    await render(<AppRoot router={router} />, {
      container: Object.assign(document.createElement("div"), { id: "root" }),
      // AppRoot owns the application router.
      router: false,
    }),
  );
  await expect.element(screen.getByText(thread.title).first()).toBeVisible();
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id };
  return { router, patches, scope };
}

async function mountApp(options: { readonly guideScope?: PluginPageScope | false } = {}) {
  await using stack = new AsyncDisposableStack();
  const guideProps = rs.fn<(props: PluginPageProps) => void>();
  const onModel = rs.fn<(value: string) => void>();
  const preferencesProps = rs.fn<(props: PluginPageProps) => void>();
  const tuningProps = rs.fn<(props: PluginPageProps) => void>();
  const registry = createComposerUiRegistry({
    format: 1,
    plugins: [guideRelease, otherRelease, settingsOnlyRelease].map((release) => ({
      enabled: true,
      release,
    })),
  });
  const registerGuide = () =>
    registry.register(guideRelease, {
      uiPlugin: {
        ...guideRelease,
        target: "web",
        contributions: [
          {
            ...guide,
            Component: (props: PluginPageProps) => {
              guideProps(props);
              return <h1>Draft validation guide</h1>;
            },
          },
          {
            ...preferences,
            Component: (props: PluginPageProps) => {
              preferencesProps(props);
              return (
                <>
                  <h1>Draft guide preferences page</h1>
                  <PluginSwitch
                    label="Example"
                    checked={props.settings?.get("example")?.value === true}
                    onCheckedChange={(checked) => void props.settings?.set("example", checked)}
                  />
                  <PluginGenerationModelPicker
                    label="Example model"
                    options={offeredModels}
                    value=""
                    onValueChange={onModel}
                  />
                </>
              );
            },
          },
          { ...find, search: hits },
        ],
      },
    });
  const unload = registerGuide();
  registry.register(otherRelease, {
    uiPlugin: {
      ...otherRelease,
      target: "web",
      contributions: [{ ...other, Component: () => <h1>Other page</h1> }],
    },
  });
  const unloadSettingsOnly = registry.register(settingsOnlyRelease, {
    uiPlugin: {
      ...settingsOnlyRelease,
      target: "web",
      contributions: [
        {
          ...tuning,
          Component: (props: PluginPageProps) => {
            tuningProps(props);
            return <h1>Only tuning page</h1>;
          },
        },
        { ...find, search: tuningHits },
      ],
    },
  });
  stack.defer(installUiComposition(registry));
  const { router, patches, scope } = await mountHost(
    stack,
    [guideRelease, otherRelease, settingsOnlyRelease].map(featurePlugin),
  );
  const guideScope = options.guideScope ?? scope;
  if (guideScope !== false) {
    await act(() => router.navigate(pluginPageLink({ id: guideId }, guideScope)));
    await expect
      .element(page.getByRole("heading", { name: "Draft validation guide" }))
      .toBeVisible();
  }
  return {
    app: stack.move(),
    router,
    registry,
    registerGuide,
    guideProps,
    preferencesProps,
    onModel,
    tuningProps,
    patches,
    scope,
    unload,
    unloadSettingsOnly,
  };
}

const settingsHeading = () => page.getByRole("heading", { name: "Draft guide preferences page" });
const lastProps = (props: ReturnType<typeof rs.fn<(props: PluginPageProps) => void>>) =>
  props.mock.lastCall![0];

it("opens the sibling settings page for the project and returns to the same thread", async () => {
  const { app, router, guideProps, preferencesProps, patches, scope, onModel } = await mountApp();
  await using _app = app;

  await expect(act(() => lastProps(guideProps).openPluginView(preferencesId))).resolves.toBe(true);
  await expect.element(settingsHeading()).toBeVisible();
  expect(router.state.location.pathname).toBe(`/settings/plugins/${guideRelease.pluginId}`);
  expect(router.state.location.search).toMatchObject({
    machine: ENVIRONMENT_ID,
    checkout: expect.stringContaining("/workspace/render"),
    threadId: thread.id,
  });
  const settingsProps = lastProps(preferencesProps);
  expect(settingsProps.scope).toEqual(scope);
  expect(settingsProps.settings!.get("example")).toEqual({ value: false, source: "default" });

  await page.getByRole("button", { name: /Example model.*Choose a model/ }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  expect(onModel).toHaveBeenCalledWith("offer-17");
  expect(patches).toEqual([]);
  await page.getByRole("switch", { name: "Example", exact: true }).click();
  await expect.poll(() => patches).toEqual([{ extensionSettings: { [exampleKey]: true } }]);

  await expect(act(() => settingsProps.openPluginView(guideId))).resolves.toBe(true);
  await expect.element(page.getByRole("heading", { name: "Draft validation guide" })).toBeVisible();
  expect(router.state.location.pathname).toBe(`/extensions/${guideId}`);
  expect(router.state.location.search).toEqual(scope);
});

it("carries a live thread without inferring a project write target", async () => {
  const origin = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
  const { app, router, guideProps, preferencesProps, patches } = await mountApp({
    guideScope: origin,
  });
  await using _app = app;
  await expect(act(() => lastProps(guideProps).openPluginView(preferencesId))).resolves.toBe(true);
  await expect.element(settingsHeading()).toBeVisible();
  expect(router.state.location.search).toEqual({
    machine: ENVIRONMENT_ID,
    threadId: thread.id,
    page: preferencesId,
  });
  const prefs = lastProps(preferencesProps);
  expect(prefs.scope).toEqual(origin);
  await expect(prefs.settings!.set("example", true)).resolves.toBe(true);
  expect(patches).toEqual([
    { extensionSettings: { [JSON.stringify([preferencesId, "example", null])]: true } },
  ]);
  await expect(act(() => prefs.openPluginView(guideId))).resolves.toBe(true);
  expect(router.state.location.search).toEqual(origin);
});

it("opens the environment target for an environment-wide page and unscoped Settings stays unscoped", async () => {
  const { app, router, guideProps, preferencesProps, patches } = await mountApp({
    guideScope: { environmentId: ENVIRONMENT_ID },
  });
  await using _app = app;

  await expect(act(() => lastProps(guideProps).openPluginView(preferencesId))).resolves.toBe(true);
  await expect.element(settingsHeading()).toBeVisible();
  expect(router.state.location.search).toEqual({ machine: ENVIRONMENT_ID, page: preferencesId });
  const settingsProps = lastProps(preferencesProps);
  expect(settingsProps.scope).toEqual({ environmentId: ENVIRONMENT_ID });
  await expect(settingsProps.settings!.set("example", true)).resolves.toBe(true);
  expect(patches).toEqual([
    { extensionSettings: { [JSON.stringify([preferencesId, "example", null])]: true } },
  ]);
  await expect(act(() => settingsProps.openPluginView(guideId))).resolves.toBe(true);
  expect(router.state.location.search).toEqual({ environmentId: ENVIRONMENT_ID });

  // The Settings sidebar and palette link without a scope and keep the target already selected.
  await act(() => router.navigate(pluginSettingsPageLink({ id: preferencesId })));
  await expect.element(settingsHeading()).toBeVisible();
  expect(router.state.location.search).toEqual({ page: preferencesId });
  await expect(act(() => lastProps(preferencesProps).openPluginView(guideId))).resolves.toBe(true);
  expect(router.state.location.search).toEqual({ environmentId: ENVIRONMENT_ID });
});

it("refuses another release, an unknown page, a replaced caller and an unloaded caller", async () => {
  const { app, router, registerGuide, guideProps, preferencesProps, unload } = await mountApp();
  await using _app = app;
  const href = router.state.location.href;
  const { openPluginView } = lastProps(guideProps);

  await expect(act(() => openPluginView(otherId))).resolves.toBe(false);
  await expect(act(() => openPluginView(`${guideRelease.pluginId}/missing`))).resolves.toBe(false);
  expect(router.state.location.href).toBe(href);

  await expect(act(() => openPluginView(preferencesId))).resolves.toBe(true);
  await expect.element(settingsHeading()).toBeVisible();
  const settingsHref = router.state.location.href;
  await expect(act(() => lastProps(preferencesProps).openPluginView(otherId))).resolves.toBe(false);
  expect(router.state.location.href).toBe(settingsHref);

  // The first load is replaced: its retained callbacks name an instance that is gone.
  const settingsOpen = lastProps(preferencesProps).openPluginView;
  await act(() => {
    unload();
    registerGuide();
  });
  await expect.element(settingsHeading()).toBeVisible();
  await expect(act(() => settingsOpen(guideId))).resolves.toBe(false);
  await expect(act(() => openPluginView(preferencesId))).resolves.toBe(false);
  expect(router.state.location.href).toBe(settingsHref);
  await expect(act(() => lastProps(preferencesProps).openPluginView(guideId))).resolves.toBe(true);
});

it("drops a thread that is no longer live and never writes a broader target", async () => {
  const { app, router, preferencesProps, patches } = await mountApp({ guideScope: false });
  await using _app = app;
  const world = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };

  await act(() =>
    router.history.push(
      `/settings/extensions/${preferencesId}?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}&threadId=ghost-thread`,
    ),
  );
  await expect.element(settingsHeading()).toBeVisible();
  // The direct link is rewritten to the Settings axes, keeping a thread only while it is live.
  await rs.waitFor(() =>
    expect(router.state.location.search).toMatchObject({ machine: ENVIRONMENT_ID }),
  );
  expect(router.state.location.search.projectId).toBe(PROJECT_ID);
  expect(router.state.location.search).toMatchObject({ checkout: expect.any(String) });
  expect(lastProps(preferencesProps).scope).toEqual(world);
  await expect(act(() => lastProps(preferencesProps).openPluginView(guideId))).resolves.toBe(true);
  expect(router.state.location.search).toEqual(world);
  expect(patches).toEqual([]);
});

it("keeps a direct link to an unknown or unspecified project from reaching any target", async () => {
  const { app, router, preferencesProps, patches } = await mountApp({ guideScope: false });
  await using _app = app;
  for (const search of [
    "environmentId=",
    "environmentId=42",
    `environmentId=${ENVIRONMENT_ID}&projectId=`,
    `environmentId=${ENVIRONMENT_ID}&projectId=%20${PROJECT_ID}`,
    `environmentId=${ENVIRONMENT_ID}&projectId=42`,
    `environmentId=${ENVIRONMENT_ID}&projectId=%5B%5D`,
    `environmentId=${ENVIRONMENT_ID}&projectId=${"x".repeat(257)}`,
    `environmentId=${ENVIRONMENT_ID}&projectId=missing`,
    `environmentId=other-env&projectId=${PROJECT_ID}`,
    `projectId=${PROJECT_ID}`,
    `machine=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}`,
  ]) {
    preferencesProps.mockClear();
    await act(() => router.history.push(`/settings/extensions/${preferencesId}?${search}`));
    // Either the page or the Settings scope refuses it; none renders the page against a target.
    await expect
      .element(
        page.getByText(
          /This extension page is unavailable\.|This environment is no longer available\./,
        ),
      )
      .toBeVisible();
    expect(preferencesProps).not.toHaveBeenCalled();
  }
  expect(patches).toEqual([]);

  // A direct link for the environment alone is still an environment target.
  await act(() =>
    router.history.push(`/settings/extensions/${preferencesId}?environmentId=${ENVIRONMENT_ID}`),
  );
  await expect.element(settingsHeading()).toBeVisible();
  expect(lastProps(preferencesProps).scope).toEqual({ environmentId: ENVIRONMENT_ID });
});

it("opens plain and keyed search hits on settings pages, one key per hit, on the project target", async () => {
  const { app, router, preferencesProps, patches, scope } = await mountApp();
  await using _app = app;
  const open = async (title: RegExp) => {
    await act(() => router.history.push(`/${ENVIRONMENT_ID}/${thread.id}`));
    openCommandPalette({ query: "hit" });
    await page.getByRole("option", { name: title }).click();
  };

  await open(/^Plain hit/);
  await expect.element(settingsHeading()).toBeVisible();
  expect(router.state.location.search).not.toHaveProperty("resultKey");
  expect(router.state.location.search).toMatchObject({
    machine: ENVIRONMENT_ID,
    threadId: thread.id,
  });
  expect(lastProps(preferencesProps).resultKey).toBeUndefined();
  expect(lastProps(preferencesProps).scope).toEqual(scope);

  const seen: Array<string | undefined> = [];
  for (const [index, title] of [/^First keyed hit/, /^Second keyed hit/].entries()) {
    await open(title);
    await rs.waitFor(() => expect(lastProps(preferencesProps).resultKey).toBe(keys[index]));
    expect(router.state.location.search).toMatchObject({ resultKey: keys[index] });
    seen.push(lastProps(preferencesProps).resultKey);
  }
  expect(seen).toEqual([...keys]);

  // The selection lands on the project: a write names the project and carries no other target.
  await expect(lastProps(preferencesProps).settings!.set("example", true)).resolves.toBe(true);
  expect(patches).toEqual([{ extensionSettings: { [exampleKey]: true } }]);

  // A navigation-page hit still opens the page with its key, in the palette's scope.
  await open(/^Guide hit/);
  await expect.element(page.getByRole("heading", { name: "Draft validation guide" })).toBeVisible();
  expect(router.state.location.search).toEqual({ ...scope, resultKey: keys[0] });
});

it("opens settings hits of a settings-only release and drops them when it unloads", async () => {
  const { app, router, tuningProps, unloadSettingsOnly } = await mountApp({ guideScope: false });
  await using _app = app;
  openCommandPalette({ query: "tuning" });
  await page.getByRole("option", { name: /^Keyed tuning hit/ }).click();
  await expect.element(page.getByRole("heading", { name: "Only tuning page" })).toBeVisible();
  expect(lastProps(tuningProps).resultKey).toBe(keys[1]);
  expect(lastProps(tuningProps).scope).toEqual({
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    threadId: thread.id,
  });
  expect(router.state.location.search).toMatchObject({
    machine: ENVIRONMENT_ID,
    resultKey: keys[1],
  });

  // A key never reaches an environment target, which no search could have named.
  await act(() =>
    router.navigate(pluginSettingsPageLink({ id: tuningId }, { machine: ENVIRONMENT_ID }, keys[1])),
  );
  await rs.waitFor(() => expect(lastProps(tuningProps).resultKey).toBeUndefined());

  await act(unloadSettingsOnly);
  await expect.element(page.getByText("This extension page is unavailable.")).toBeVisible();
});

it("opens a plugin Settings row on the palette's project and thread, and not after unload", async () => {
  const { app, router, preferencesProps, registry, scope, unload } = await mountApp();
  await using _app = app;
  // The field label is a search term of its page.
  openCommandPalette({ query: "Show draft example" });
  await page.getByRole("option", { name: /Draft guide preferences/ }).click();
  await expect.element(settingsHeading()).toBeVisible();
  expect(router.state.location.search).toMatchObject({
    machine: ENVIRONMENT_ID,
    threadId: thread.id,
  });
  expect(lastProps(preferencesProps).scope).toEqual(scope);
  expect(registry.getSnapshot().settingsPages.map((entry) => entry.id)).toContain(preferencesId);

  await act(unload);
  expect(registry.getSnapshot().settingsPages.map((entry) => entry.id)).not.toContain(
    preferencesId,
  );
});

it("refuses a retained Settings row after its checkout disappears and keeps an unscoped row usable", async () => {
  const { app, scope, router, preferencesProps, patches } = await mountApp({ guideScope: false });
  await using _app = app;
  const rows = rs.fn<(items: ReturnType<typeof useCommandPaletteSettingsItems>) => void>();
  function Probe({ origin }: { origin?: PluginPageScope }) {
    rows(useCommandPaletteSettingsItems(true, origin));
    return null;
  }
  await using screen = await render(<Probe origin={scope} />, { router: "/" });
  const navigate = rs
    .spyOn(screen.router!, "navigate")
    .mockImplementation((link) => router.navigate(link));
  const row = () =>
    rows.mock.lastCall![0].find((item) => item.value === `plugin-settings:${preferencesId}`)!;
  await rs.waitFor(() => expect(row()).toBeDefined());
  const retained = row();
  await act(() => appAtomRegistry.ensureNode(environmentProjects.projectsAtom).setInitialValue([]));
  await act(() => retained.run!());
  expect(navigate).not.toHaveBeenCalled();
  expect(preferencesProps).not.toHaveBeenCalled();
  expect(patches).toEqual([]);
  await screen.rerender(<Probe />);
  await act(() => row().run!());
  await expect.element(settingsHeading()).toBeVisible();
  expect(lastProps(preferencesProps).scope).toEqual({ environmentId: ENVIRONMENT_ID });
});

it("refuses a replacement project at the same checkout until the host selects a new target", async () => {
  const { app, router, preferencesProps, patches } = await mountApp({ guideScope: false });
  await using _app = app;
  await act(() =>
    router.history.push(
      `/settings/extensions/${preferencesId}?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}`,
    ),
  );
  await expect.element(settingsHeading()).toBeVisible();
  const previous = lastProps(preferencesProps);
  expect(await previous.settings!.set("example", true)).toBe(true);
  preferencesProps.mockClear();
  const projects = environmentProjects.projectsAtom;
  const replacement = ProjectId.make("project-render-replacement");
  const updated = appAtomRegistry
    .get(projects)
    .map((project) => (project.id === PROJECT_ID ? { ...project, id: replacement } : project));
  await act(() => appAtomRegistry.ensureNode(projects).setInitialValue(updated));
  await expect.element(page.getByText("This extension page is unavailable.")).toBeVisible();
  expect(preferencesProps.mock.calls.map(([props]) => props.scope.projectId)).not.toContain(
    replacement,
  );
  expect(await previous.settings!.set("example", false)).toBe(false);
  expect(patches).toEqual([{ extensionSettings: { [exampleKey]: true } }]);

  await act(() =>
    router.navigate(pluginSettingsPageLink({ id: preferencesId }, { machine: ENVIRONMENT_ID })),
  );
  await expect.element(settingsHeading()).toBeVisible();
  expect(await lastProps(preferencesProps).settings!.set("example", false)).toBe(true);
  expect(patches[1]).toEqual({
    extensionSettings: { [JSON.stringify([preferencesId, "example", null])]: false },
  });
});

it("does not navigate from a retained plugin Settings row after its release unloads", async () => {
  const { app, registry, unload } = await mountApp({ guideScope: false });
  await using _app = app;
  const rows = rs.fn<(items: ReturnType<typeof useCommandPaletteSettingsItems>) => void>();
  function Probe() {
    rows(
      useCommandPaletteSettingsItems(true, {
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
      }),
    );
    return null;
  }
  await using screen = await render(<Probe />, { router: "/" });
  const navigate = rs.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  const row = () =>
    rows.mock.lastCall![0].find((item) => item.value === `plugin-settings:${preferencesId}`)!;
  await rs.waitFor(() => expect(row()).toBeDefined());
  const retained = row();

  await retained.run!();
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(navigate.mock.lastCall![0]).toMatchObject({
    to: "/settings/plugins/$",
    search: { machine: ENVIRONMENT_ID, page: preferencesId },
  });

  await act(unload);
  expect(registry.getSnapshot().settingsPages.map((entry) => entry.id)).not.toContain(
    preferencesId,
  );
  await retained.run!();
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("uses only the active environment catalog for navigation keywords and revokes old rows", async () => {
  const { app, scope, unload, registerGuide } = await mountApp({ guideScope: false });
  await using _app = app;
  const rows = rs.fn<(items: ReturnType<typeof usePluginPaletteItems>["pageItems"]) => void>();
  function Probe() {
    rows(usePluginPaletteItems("", scope, []).pageItems);
    return null;
  }
  await using screen = await render(<Probe />, { router: "/" });
  const row = () => rows.mock.lastCall![0].find((item) => item.value === `plugin-page:${guideId}`);
  await rs.waitFor(() => expect(row()?.searchTerms).toEqual([guide.title]));
  const active = {
    ...featurePlugin(guideRelease),
    navigationPageSearchTerms: { [guideId]: ["tutorial"], [otherId]: ["foreign"] },
  };
  await act(() => publishFeaturePlugins([active, featurePlugin(otherRelease)]));
  await rs.waitFor(() => expect(row()?.searchTerms).toEqual([guide.title, "tutorial"]));
  expect(
    rows.mock.lastCall![0].find((item) => item.value === `plugin-page:${otherId}`)?.searchTerms,
  ).toEqual([other.title]);
  const retained = row()!;
  const navigate = rs.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
  await act(() => {
    unload();
    registerGuide();
  });
  await retained.run!();
  expect(navigate).not.toHaveBeenCalled();
  for (const stale of [
    { ...active, releaseId: "other" },
    { ...active, available: false },
  ]) {
    await act(() => publishFeaturePlugins([stale]));
    await rs.waitFor(() => expect(row()).toBeUndefined());
    await act(() => publishFeaturePlugins([active]));
    await rs.waitFor(() => expect(row()?.searchTerms).toEqual([guide.title, "tutorial"]));
  }
});

async function mountEmittedPages(stack: AsyncDisposableStack) {
  createTestFederationHost();
  const release = threadContextPagesRelease("http://127.0.0.1:3103/mf-manifest.json");
  const installed = await initializeFederatedFeaturePlugins(undefined, {
    format: 1,
    plugins: [{ enabled: true, release }],
  });
  stack.defer(installed.dispose);
  const guideId = `${release.pluginId}/guide`;
  const preferencesId = `${release.pluginId}/preferences`;
  const snapshot = installed.registry.getSnapshot();
  expect(snapshot.pages.map((page) => page.id)).toEqual([guideId]);
  expect(snapshot.settingsPages.map((page) => page.id)).toEqual([preferencesId]);
  expect(snapshot.searchSources.map((source) => source.id)).toEqual([`${release.pluginId}/find`]);
  const host = await mountHost(stack, [
    {
      ...featurePlugin(release),
      operations: release.operations,
      navigationPageSearchTerms: { [guideId]: release.contributions[0].searchTerms },
    },
  ]);
  return { ...host, registry: installed.registry, release, guideId, preferencesId };
}

it("opens the emitted guide by keyword, keeps its scope in Preferences and revokes both pages", async () => {
  await using stack = new AsyncDisposableStack();
  const { router, registry, release, guideId, preferencesId, scope, patches } =
    await mountEmittedPages(stack);
  const guide = page.getByRole("option", { name: /^Context guide/ });
  openCommandPalette({ query: "tutorial" });
  await guide.click();
  const open = page.getByRole("button", { name: "Open preferences" });
  await expect.element(open).toBeVisible();
  expect(router.state.location.search).toEqual(scope);
  await open.click();
  const toggle = page.getByRole("checkbox", { name: "Show context labels" });
  await expect.element(toggle).toBeVisible();
  expect(router.state.location.pathname).toBe(`/settings/plugins/${release.pluginId}`);
  await expect
    .element(page.getByText(`${ENVIRONMENT_ID} / ${PROJECT_ID} / ${thread.id}`))
    .toBeVisible();
  await toggle.click();
  await rs.waitFor(() =>
    expect(patches).toEqual([
      { extensionSettings: { [JSON.stringify([preferencesId, "labels", PROJECT_ID])]: true } },
    ]),
  );
  await page.getByRole("button", { name: "Back to guide" }).click();
  await expect.element(open).toBeVisible();
  expect(router.state.location.search).toEqual(scope);

  const origin = { environmentId: ENVIRONMENT_ID, threadId: thread.id };
  await act(() => router.navigate(pluginPageLink({ id: guideId }, origin)));
  await open.click();
  await expect.element(page.getByText(`${ENVIRONMENT_ID} / ${thread.id}`)).toBeVisible();
  expect(router.state.location.search).toEqual({
    machine: ENVIRONMENT_ID,
    threadId: thread.id,
    page: preferencesId,
  });
  await act(() => registry.markUnavailable(release.pluginId, new Error("unloaded")));
  await expect.element(page.getByText("This extension page is unavailable.")).toBeVisible();
  await expect.element(toggle).not.toBeAttached();
  await act(() => router.history.push(`/${ENVIRONMENT_ID}/${thread.id}`));
  openCommandPalette({ query: "tutorial" });
  await expect.element(page.getByRole("combobox")).toHaveValue("tutorial");
  await expect.element(guide).not.toBeAttached();
  expect(registry.getSnapshot().searchSources).toHaveLength(0);
});

it("opens two paginated results from the emitted search source on the same project settings page", async () => {
  await using stack = new AsyncDisposableStack();
  const { router, scope, release } = await mountEmittedPages(stack);
  const reads: PluginOperationInput[] = [];
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    reads.push(input);
    return Effect.succeed({
      requestId: input.requestId,
      value: { ...scope, projectTitle: "Garden", threadTitle: "Seedlings" },
    });
  });
  for (const [title, key] of [
    ["Garden", "project"],
    ["Seedlings", "thread"],
  ] as const) {
    await act(() => router.history.push(`/${ENVIRONMENT_ID}/${thread.id}`));
    openCommandPalette({ query: "lookup" });
    await page.getByRole("option", { name: `Lookup ${title}` }).click();
    await expect.element(page.getByText(`Selected labels:${key}`)).toBeVisible();
    expect(router.state.location.pathname).toBe(`/settings/plugins/${release.pluginId}`);
    await expect
      .element(page.getByText(`${ENVIRONMENT_ID} / ${PROJECT_ID} / ${thread.id}`))
      .toBeVisible();
  }
  expect(reads.length).toBeGreaterThanOrEqual(3);
  for (const read of reads) {
    expect(read).toMatchObject({
      scope,
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "active",
      operationId: "thread-context",
    });
  }
});

it("opens the matching federated page from the composer and lists it once in the palette", async () => {
  await using stack = new AsyncDisposableStack();
  const { router, release } = await mountEmittedPages(stack);
  await act(() =>
    publishFeaturePlugins([
      {
        ...featurePlugin(release),
        operations: [{ localId: "read", version: "1", scope: "project", access: "read" }],
        screens: [
          {
            localId: "guide",
            title: "Context guide",
            operationId: "read",
            placements: ["composer-actions", "thread-actions"],
          },
        ],
      },
    ]),
  );
  openCommandPalette({ query: "Context guide" });
  await expect.element(page.getByRole("option", { name: /^Context guide/ })).toBeVisible();
  await pressKeys("{Escape}");
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Context guide" }).click();
  await expect.element(page.getByRole("button", { name: "Open preferences" })).toBeVisible();
  expect(router.state.location.search).toEqual({
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
  });
});

it("opens a project page from the composer and drops the old page on replacement", async () => {
  await using stack = new AsyncDisposableStack();
  const active: ServerFeaturePlugin = {
    ...featurePlugin({ pluginId: "example/notes", releaseId: "v1" }),
    operations: [{ localId: "read", version: "1", scope: "project", access: "read" }],
    screens: [
      {
        localId: "notes",
        title: "Project notes",
        operationId: "read",
        placements: ["composer-actions"],
      },
      { localId: "detail", title: "Note", operationId: "read", linkOnly: true },
    ],
  };
  const reads: PluginOperationInput[] = [];
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
    reads.push(input);
    const { screenId } = input.input as { screenId: string };
    const value: PluginScreenView = {
      sections: [
        {
          items: [
            screenId === "notes"
              ? {
                  kind: "link",
                  label: "Read note",
                  screenId: "detail",
                  parameters: { note: "1" },
                  presentation: {
                    icon: "person",
                    status: "active",
                    badge: "In review",
                    detail: "Team notebook",
                    metrics: [{ label: "Comments", value: "12" }],
                  },
                }
              : { kind: "text", text: "Original note" },
          ],
        },
      ],
    };
    return Effect.succeed({ requestId: input.requestId, value });
  });
  await mountHost(stack, [active]);
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Project notes" }).click();
  await expect.element(page.getByText("In review", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Team notebook")).toBeVisible();
  await expect.element(page.getByText("Comments", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Read note/ }).click();
  await expect.element(page.getByText("Original note")).toBeVisible();
  expect(reads.at(-1)).toMatchObject({
    scope: { type: "project", environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
    generation: "active",
    input: { screenId: "detail", parameters: { note: "1" } },
  });
  await act(() => publishFeaturePlugins([{ ...active, generation: "next" }]));
  await expect.element(page.getByText(/This screen isn't available/)).toBeVisible();
  await expect.element(page.getByText("Original note")).not.toBeAttached();
  expect(reads.every((read) => read.generation === "active")).toBe(true);
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
});

it("reviews a plugin screen's model and switch and keeps Review focused after validation", async () => {
  await using stack = new AsyncDisposableStack();
  const limits: ServerFeaturePlugin = {
    ...featurePlugin({ pluginId: "example/limits", releaseId: "v1" }),
    operations: [{ localId: "read", version: "1", scope: "environment", access: "read" }],
    screens: [{ localId: "limits", title: "Limits", operationId: "read" }],
  };
  const catalog: PluginCatalog = {
    registries: [],
    plugins: [
      {
        pluginId: limits.pluginId,
        kind: "feature",
        title: "Limits",
        description: "Sets a limit.",
        installed: { releaseId: limits.releaseId, enabled: true },
        update: "none",
        usedBy: [],
        hasSettings: false,
      },
    ],
    restartRequired: false,
    canRollback: { provider: false, feature: false },
    overridden: { provider: false, feature: false },
  };
  type LimitsInput = { limit?: string; model?: string; enabled?: boolean; review?: boolean };
  const view = ({
    limit = "20",
    model = "",
    enabled = false,
    review,
  }: LimitsInput): PluginScreenView => ({
    sections: [
      {
        items: [
          ...(review ? [{ kind: "text", text: "Too high.", tone: "danger" } as const] : []),
          { kind: "toggle", id: "enabled", label: "Apply limit", value: enabled },
          {
            kind: "choice",
            id: "model",
            label: "Target model",
            value: model,
            options: offeredModels,
          },
          { kind: "text-input", id: "limit", label: "Limit", value: limit },
          { kind: "submit", label: "Review", parameters: { review: true } },
        ],
      },
    ],
  });
  const answered = Deferred.makeUnsafe<void>();
  const reviews: LimitsInput[] = [];
  using _catalog = answerRpc(WS_METHODS.serverListPlugins, () => Effect.succeed(catalog));
  using _reads = answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) =>
    Effect.gen(function* () {
      const { parameters } = input.input as { parameters: LimitsInput };
      if (parameters.review) {
        reviews.push(parameters);
        yield* Deferred.await(answered);
      }
      return { requestId: input.requestId, value: view(parameters) };
    }),
  );
  const { router } = await mountHost(stack, [limits]);
  const { environment } = makeServerConfig([], false);
  await act(() =>
    publishServerConfig({
      environment: {
        ...environment,
        capabilities: { ...environment.capabilities, pluginCatalog: true },
      },
    }),
  );
  await act(() => router.history.push(`/settings/plugins/${limits.pluginId}`));

  await page.getByRole("button", { name: "Open Limits" }).click();
  const enabled = page.getByRole("switch", { name: "Apply limit" });
  await enabled.click();
  await page.getByRole("button", { name: /Choose a model/ }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await page.getByRole("textbox", { name: "Limit" }).fill("99");
  const review = page.getByRole("button", { name: "Review" });
  await review.click();
  await rs.waitFor(() =>
    expect(reviews).toEqual([{ limit: "99", model: "offer-42", enabled: true, review: true }]),
  );
  await expect.element(review).toBeFocused();

  Deferred.doneUnsafe(answered, Effect.void);
  await expect.element(page.getByText("Too high.")).toBeVisible();
  await expect.element(review).toBeFocused();
  await expect.element(enabled).toBeChecked();
  await expect.element(page.getByRole("button", { name: /GPT-5\.5/ })).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Limit" })).toHaveValue("99");
});
