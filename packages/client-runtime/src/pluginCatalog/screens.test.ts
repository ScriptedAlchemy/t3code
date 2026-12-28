import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { describe, expect, it } from "@rstest/core";
import * as Schema from "effect/Schema";
import { mSource } from "gt-i18n";

import { EXTERNAL_HISTORY_PLUGIN_ID } from "../externalHistory/index.ts";
import {
  extensionFormFields,
  extensionSettingsPatch,
  pluginFormDraft,
  providerFormFields,
  settlePluginForm,
} from "./forms.ts";
import {
  pluginHostSurface,
  pluginScreenAccessKey,
  pluginScreenChangeOf,
  pluginScreenKeepsAnswer,
  pluginSurfaceUsesProjects,
  submittedScreenParameters,
} from "./screens.ts";

const plugin = Schema.decodeUnknownSync(ServerFeaturePlugin)({
  pluginId: "example/archive",
  releaseId: "v1",
  hostApiVersion: "1",
  available: true,
  generation: "one",
  operations: [
    { localId: "all", version: "2", scope: "environment", access: "read" },
    { localId: "thread", version: "1", scope: "thread", access: "read" },
  ],
  settingsPages: [
    {
      id: "example/archive/prefs",
      title: "Preferences",
      fields: [
        {
          kind: "number",
          id: "days",
          label: "Days",
          default: 7,
          scopes: ["environment", "project"],
        },
        { kind: "boolean", id: "on", label: "On", default: false, scopes: ["environment"] },
        { kind: "a later kind", id: "new", label: "New", scopes: ["environment"] },
      ],
    },
  ],
  screens: [
    { localId: "search", title: "Search", operationId: "all" },
    { localId: "broken", title: "Broken", operationId: "thread" },
  ],
});

const decodeView = Schema.decodeUnknownSync(PluginScreenView);

it("offers a running plugin's screens and leaves out what a phone cannot open", () => {
  const { screens, settingsPages } = pluginHostSurface(
    { featurePlugins: [plugin] },
    plugin.pluginId,
  );
  expect(
    screens.map(({ localId, scope, source }) => [localId, scope, source.operationVersion]),
  ).toEqual([["search", "environment", "2"]]);
  // The page must name a project whenever a value can be saved for one.
  expect(pluginSurfaceUsesProjects({ settingsPages, screens })).toBe(true);
  expect(pluginSurfaceUsesProjects({ settingsPages: [], screens })).toBe(false);
  // A field kind from a later host must not take the known ones with it.
  expect(settingsPages[0]?.fields.map(({ id }) => id)).toEqual(["days", "on"]);
  expect(
    pluginHostSurface({ featurePlugins: [{ ...plugin, available: false }] }, plugin.pluginId),
  ).toEqual({ settingsPages: [], screens: [] });
});

it("asks again and starts empty when the history permission changes", () => {
  const history = {
    ...plugin,
    pluginId: EXTERNAL_HISTORY_PLUGIN_ID,
    screens: [
      { localId: "search", title: "Search", operationId: "all" },
      { localId: "message", title: "Message", operationId: "all", linkOnly: true as const },
    ],
  };
  const screensOf = (entry: typeof plugin, enabled: boolean) =>
    pluginHostSurface(
      { featurePlugins: [entry], settings: { externalHistory: { enabled } } },
      entry.pluginId,
    ).screens;
  const [search, message] = screensOf(history, true);
  const [, revoked] = screensOf(history, false);
  expect(revoked!.source).not.toEqual(message!.source);
  expect(pluginScreenAccessKey(revoked!)).not.toBe(pluginScreenAccessKey(message!));
  expect([search!, message!].map(pluginScreenKeepsAnswer)).toEqual([true, false]);
  expect(screensOf(plugin, true)).toEqual(screensOf(plugin, false));
});

it("submits every input of a screen, edited or not, under the button's own parameters", () => {
  const view = decodeView({
    sections: [
      {
        items: [
          { kind: "text-input", id: "query", label: "Text", value: "" },
          { kind: "toggle", id: "drafts", label: "Drafts", value: true },
          { kind: "a later kind", id: "later" },
          { kind: "submit", label: "Next", parameters: { from: "400" } },
        ],
      },
    ],
  });
  expect(
    submittedScreenParameters(view, { query: "deploy", drafts: false }, { from: "400" }),
  ).toEqual({
    query: "deploy",
    drafts: false,
    from: "400",
  });
  expect(submittedScreenParameters(view, {}, undefined)).toEqual({ query: "", drafts: true });
});

it("runs only a command that fits the screen", () => {
  const command = { version: "1", confirm: { title: "Sure?", button: "Yes" } };
  const { screens } = pluginHostSurface(
    {
      featurePlugins: [
        {
          ...plugin,
          domains: [
            {
              localId: "notes",
              stateVersion: 1,
              commands: [
                { ...command, localId: "everywhere", scope: "environment" },
                { ...command, localId: "project", scope: "project" },
                { ...command, localId: "thread" },
              ],
            },
          ],
        },
      ],
    },
    plugin.pluginId,
  );
  const changeOf = (commandId: string) =>
    pluginScreenChangeOf(
      screens[0]!,
      ProjectId.make("project"),
      { kind: "command", label: "Run", domainId: "notes", commandId },
      { id: "one" },
    );
  expect(changeOf("everywhere")).toMatchObject({
    command: { localId: "everywhere", confirm: command.confirm },
    projectId: null,
    parameters: { id: "one" },
  });
  for (const commandId of ["project", "thread", "missing"])
    expect(changeOf(commandId)).toBeUndefined();
});

describe("plugin forms", () => {
  const page = plugin.settingsPages![0]!;
  const projectId = ProjectId.make("project");

  it("saves a project value over the environment's, and only what the project can set", () => {
    const saved = extensionSettingsPatch(page.id, null, { days: 14 }).extensionSettings;
    const fields = extensionFormFields(page, projectId, saved as Record<string, number>);
    expect(fields).toMatchObject([{ key: "days", saved: 14, clearable: false }]);
    const settle = (days: string) =>
      settlePluginForm(fields, { ...pluginFormDraft(fields), days }, () => [], mSource);
    expect(settle("14").values).toEqual({});
    expect(settle("many")).toMatchObject({ values: {}, problem: expect.stringContaining("Days") });
    const { values } = settle("30");
    const patch = extensionSettingsPatch(page.id, projectId, values).extensionSettings;
    expect(
      extensionFormFields(page, projectId, { ...saved, ...patch } as Record<string, number>),
    ).toMatchObject([{ saved: 30, clearable: true }]);
  });

  it("keeps a stored secret that was not replaced", () => {
    const fields = providerFormFields(
      [
        { type: "secret", key: "token", label: "Token" },
        { type: "text", key: "url", label: "URL" },
      ],
      { token: { saved: true }, url: "https://one.example" },
    );
    const settle = (edits: Parameters<typeof settlePluginForm>[1]) =>
      settlePluginForm(fields, { ...pluginFormDraft(fields), ...edits }, () => [], mSource);
    expect(settle({ url: "" })).toEqual({ values: { url: null }, problem: undefined });
    expect(settle({ token: { sourceId: null, text: "new" } }).values).toEqual({ token: "new" });
    const unknownSource = { sourceId: SecretProviderId.make("vault"), text: "op://a/b" };
    expect(settle({ token: unknownSource })).toMatchObject({
      values: {},
      problem: expect.any(String),
    });
  });
});
