import { describe, expect, it } from "@rstest/core";

import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { createPluginRuntimeClient } from "./client.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
  type SettingsSectionAction,
  type SettingsSectionBody,
} from "./protocol.ts";
import {
  pluginPlacesBody,
  settingsSectionActHandler,
  settingsSectionBodyShows,
  settingsSectionMount,
} from "./settingsSection.ts";
import { sectionOffers } from "./settingsSectionRules.ts";

const dispatchSectionAction = (
  readNow: () => SettingsSectionBody | null,
  action: SettingsSectionAction,
  perform: (action: SettingsSectionAction) => Promise<boolean>,
) => settingsSectionActHandler(readNow, perform)({ action });

type StartupBody = Extract<SettingsSectionBody, { _tag: "plugins-startup" }>;
type StartupPlugin = StartupBody["plugins"][number];

const plugin = (pluginId: string, overrides: Partial<StartupPlugin> = {}): StartupPlugin => ({
  pluginId,
  releaseId: "one",
  title: null,
  available: false,
  startup: { status: "failed", canRetry: true },
  hasHomepage: true,
  ...overrides,
});

const startup = (canRetry: boolean, plugins: ReadonlyArray<StartupPlugin>): StartupBody => ({
  _tag: "plugins-startup",
  plugins,
  canRetry,
});

const retry = (pluginId: string): SettingsSectionAction => ({ _tag: "retryPlugin", pluginId });
const website = (pluginId: string): SettingsSectionAction => ({
  _tag: "openPluginWebsite",
  pluginId,
});

/** A real page client and host, joined through the script the native view injects. */
function connect(body: SettingsSectionBody | undefined, sectionId = "plugins-startup") {
  const acted: SettingsSectionAction[] = [];
  const bodies: SettingsSectionBody[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount: settingsSectionMount({
      app: "mobile",
      environmentId: "env",
      projectId: null,
      sectionId,
      admitted: [],
      body,
    }),
    theme: "light",
    locale: "en",
    handlers: () => ({
      "settingsSection.act": async ({ action }) => {
        acted.push(action);
        return { ok: true };
      },
    }),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.onSectionBody((next) => bodies.push(next));
  client.post({ _tag: "ready" });
  return { host, client, acted, bodies };
}

describe("page-drawn settings sections", () => {
  it("offers only what web's control shows for each plugin", () => {
    const body = startup(true, [
      plugin("failed"),
      plugin("final", { startup: { status: "failed", canRetry: false } }),
      plugin("starting", { startup: { status: "starting", canRetry: false } }),
      plugin("refused", { startup: null }),
      plugin("plain", { startup: null, hasHomepage: false }),
    ]);
    expect(sectionOffers(body, retry("failed"))).toBe(true);
    expect(sectionOffers(body, retry("final"))).toBe(false);
    expect(sectionOffers(body, retry("starting"))).toBe(false);
    expect(sectionOffers(body, retry("refused"))).toBe(false);
    expect(sectionOffers(body, retry("missing"))).toBe(false);
    expect(sectionOffers(startup(false, body.plugins), retry("failed"))).toBe(false);
    expect(sectionOffers(body, website("failed"))).toBe(true);
    expect(sectionOffers(body, website("refused"))).toBe(true);
    expect(sectionOffers(body, website("starting"))).toBe(false);
    expect(sectionOffers(body, website("plain"))).toBe(false);
    expect(sectionOffers(undefined, website("failed"))).toBe(false);
  });

  it("passes on only actions the data the host last sent offers", async () => {
    const page = connect(startup(true, [plugin("a")]));
    expect(await page.client.request("settingsSection.act", { action: retry("a") })).toEqual({
      ok: true,
    });
    expect(await page.client.request("settingsSection.act", { action: retry("b") })).toEqual({
      ok: false,
      code: "forbidden",
    });
    // The connection lost the right to start plugins: the page hears, and the host refuses.
    page.host.sectionBody(startup(false, [plugin("a")]));
    expect(page.bodies).toEqual([startup(false, [plugin("a")])]);
    expect(await page.client.request("settingsSection.act", { action: retry("a") })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(page.acted).toEqual([retry("a")]);
  });

  it("gives a section without data, or another section's data, nothing to act on", async () => {
    const bare = connect(undefined);
    expect(await bare.client.request("settingsSection.act", { action: website("a") })).toEqual({
      ok: false,
      code: "forbidden",
    });
    // A section the app draws itself keeps no data, and takes none later.
    const native = connect(startup(true, [plugin("a")]), "plugin-options");
    native.host.sectionBody(startup(true, [plugin("a")]));
    expect(native.bodies).toEqual([]);
    expect(await native.client.request("settingsSection.act", { action: retry("a") })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect([...bare.acted, ...native.acted]).toEqual([]);
  });

  it("checks the client's data as it is when the action arrives, not when it was sent", async () => {
    let now: SettingsSectionBody | null = startup(true, [plugin("a")]);
    const performed: SettingsSectionAction[] = [];
    const perform = async (action: SettingsSectionAction) => {
      performed.push(action);
      return true;
    };
    expect(await dispatchSectionAction(() => now, retry("a"), perform)).toEqual({ ok: true });
    now = startup(false, [plugin("a")]);
    expect(await dispatchSectionAction(() => now, retry("a"), perform)).toEqual({
      ok: false,
      code: "forbidden",
    });
    now = startup(true, [plugin("a", { startup: { status: "starting", canRetry: false } })]);
    expect(await dispatchSectionAction(() => now, retry("a"), perform)).toEqual({
      ok: false,
      code: "forbidden",
    });
    now = null;
    expect(await dispatchSectionAction(() => now, website("a"), perform)).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(
      await dispatchSectionAction(
        () => startup(true, [plugin("a")]),
        website("a"),
        async () => false,
      ),
    ).toEqual({ ok: false, code: "failed" });
    expect(performed).toEqual([retry("a")]);
  });

  it("lists only the running release's panels and toolbar this client hosts", () => {
    const running = (pluginId: string, releaseId: string) => ({
      pluginId,
      releaseId,
      hostApiVersion: featureHostCompatibility.hostApiVersion,
      available: true,
      generation: "g1",
      operations: [],
    });
    const config = {
      environment: { environmentId: "env" },
      featurePlugins: [running("a", "one"), running("b", "one")],
    } as unknown as Parameters<typeof pluginPlacesBody>[0]["config"];
    const entry = (
      id: string,
      pluginId: string,
      extra: Partial<PluginRuntimeContribution>,
    ): PluginRuntimeContribution => ({
      id,
      pluginId,
      releaseId: "one",
      surface: "workspace.panel",
      title: id,
      order: 0,
      ...extra,
    });
    const contributions = [
      entry("a/panel", "a", {}),
      entry("a/old-panel", "a", { releaseId: "zero" }),
      entry("b/panel", "b", {}),
      entry("a/editor", "a", { surface: "composer.surface", composerPart: "editor" }),
    ];
    const body = pluginPlacesBody({ config, environmentId: "env", contributions, pluginId: "a" });
    expect(body).toEqual({
      _tag: "plugin-places",
      panels: [{ id: "a/panel", title: "a/panel" }],
      // This client keeps its own editor, so only a toolbar puts the plugin in its composer.
      inComposer: false,
    });
    const toolbar = entry("a/toolbar", "a", {
      surface: "composer.surface",
      composerPart: "toolbar",
    });
    expect(
      pluginPlacesBody({
        config,
        environmentId: "env",
        contributions: [...contributions, toolbar],
        pluginId: "a",
      }).inComposer,
    ).toBe(true);
    // Another environment's config admits nothing here.
    expect(
      settingsSectionBodyShows(
        pluginPlacesBody({ config, environmentId: "other", contributions, pluginId: "a" }),
      ),
    ).toBe(false);
    // Nothing in the section acts.
    expect(sectionOffers(body, website("a"))).toBe(false);
  });
});
