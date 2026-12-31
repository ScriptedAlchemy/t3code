import { describe, expect, it } from "@rstest/core";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";

import { extensionSettingKey } from "../pluginCatalog/extensionSettings.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { settingsPageHandlers, settingsPageMount } from "./settingsPage.ts";

const PAGE = "t3/notes/preferences";
const project = ProjectId.make("p");
const fields: ReadonlyArray<PluginSettingField> = [
  { id: "limit", label: "Limit", kind: "number", default: 5, scopes: ["environment", "project"] },
  { id: "global", label: "Global", kind: "boolean", default: false, scopes: ["environment"] },
];

/** A settings page on a project, wired to a server that saves patches as a real one would. */
function connect(options: { readonly writable?: boolean; readonly drops?: boolean } = {}) {
  let saved: Record<string, ExtensionSettingValue> = {
    [extensionSettingKey(PAGE, "limit", null)]: 8,
  };
  const patches: ServerSettingsPatch[] = [];
  let permitted = options.writable ?? true;
  const mount = settingsPageMount({
    contributionId: PAGE,
    environmentId: "env",
    projectId: project,
    fields,
    saved,
    writable: options.writable ?? true,
  });
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () =>
      settingsPageHandlers({
        contributionId: PAGE,
        projectId: project,
        fields,
        permitted: () => permitted,
        persist: async (patch) => {
          patches.push(patch);
          if (options.drops) return saved;
          const next = { ...saved };
          for (const [key, value] of Object.entries(patch.extensionSettings ?? {}))
            if (value === null) delete next[key];
            else next[key] = value;
          saved = next;
          return saved;
        },
      }),
    send: (message) => client.receive(JSON.stringify(message)),
    onState: () => {},
  });
  const client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  return { mount, client, patches, revoke: () => (permitted = false) };
}

describe("plugin settings page bridge", () => {
  it("opens with resolved values, saves a project value and resets to the environment's", async () => {
    const { mount, client, patches } = connect();
    expect(mount.values).toEqual({
      limit: { value: 8, source: "environment" },
      global: { value: false, source: "default" },
    });
    expect(await client.request("settings.set", { fieldId: "limit", value: 3 })).toEqual({
      ok: true,
      setting: { value: 3, source: "project" },
    });
    expect(await client.request("settings.reset", { fieldId: "limit" })).toEqual({
      ok: true,
      setting: { value: 8, source: "environment" },
    });
    expect(patches).toEqual([
      { extensionSettings: { [extensionSettingKey(PAGE, "limit", project)]: 3 } },
      { extensionSettings: { [extensionSettingKey(PAGE, "limit", project)]: null } },
    ]);
  });

  it("refuses writes the page may not make, and saves nothing for them", async () => {
    const { client, patches, revoke } = connect();
    const refused = (code: string) => ({ ok: false, code });
    expect(await client.request("settings.set", { fieldId: "other", value: 1 })).toEqual(
      refused("forbidden"),
    );
    expect(await client.request("settings.set", { fieldId: "limit", value: "many" })).toEqual(
      refused("invalid-input"),
    );
    // Declared for the environment only, and this page is open on a project.
    expect(await client.request("settings.set", { fieldId: "global", value: true })).toEqual(
      refused("invalid-input"),
    );
    // A settings page cannot reach what a code view may.
    expect(await client.request("pullRequest.readRevisionFile", { path: "src/a.ts" })).toEqual(
      refused("forbidden"),
    );
    revoke();
    expect(await client.request("settings.set", { fieldId: "limit", value: 2 })).toEqual(
      refused("forbidden"),
    );
    expect(patches).toEqual([]);
  });

  it("refuses every write on a read-only connection", async () => {
    const { client, patches } = connect({ writable: false });
    expect(await client.request("settings.reset", { fieldId: "limit" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(patches).toEqual([]);
  });

  it("reports a write the server did not keep", async () => {
    const { client } = connect({ drops: true });
    expect(await client.request("settings.set", { fieldId: "limit", value: 4 })).toEqual({
      ok: false,
      code: "unavailable",
    });
  });
});
