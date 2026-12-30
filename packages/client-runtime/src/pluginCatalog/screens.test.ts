import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { describe, expect, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
  followPluginScreen,
  pluginHostSurface,
  pluginScreenAccessKey,
  pluginScreenAsksForCorrection,
  pluginScreenBesideError,
  pluginScreenChangeOf,
  pluginScreenModelOptions,
  pluginScreenReading,
  pluginScreenRecordKey,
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
  const view = decodeView({
    sections: [
      { items: [{ kind: "text-input", id: "query", label: "Text", value: "deploy" }] },
      { title: "Results", items: [{ kind: "text", text: "An old match" }] },
    ],
  });
  expect(pluginScreenBesideError(search!, view)).toEqual({ sections: [view.sections[0]] });
  expect(pluginScreenBesideError(message!, { sections: [view.sections[1]!] })).toBeNull();
  expect(pluginScreenBesideError(screensOf(plugin, true)[0]!, view)).toBe(view);
  expect(screensOf(plugin, true)).toEqual(screensOf(plugin, false));
});

const step = (at: string, next?: string) => ({
  title: at,
  sections: [],
  ...(next === undefined ? {} : { continues: { at: next } }),
});

it.effect("follows a screen until it ends, stops at once, and never repeats a step", () =>
  Effect.gen(function* () {
    const shown: Array<string | undefined> = [];
    const emit = (view: PluginScreenView) => Effect.sync(() => void shown.push(view.title));
    const follow = (next: (at: string) => string | undefined) =>
      followPluginScreen(
        ({ at }) => Effect.succeed(step(String(at), next(String(at)))),
        { at: "0" },
        emit,
      );
    expect(yield* follow((at) => (at === "2" ? undefined : String(Number(at) + 1)))).toEqual(
      step("2"),
    );
    expect(shown.splice(0)).toEqual(["0", "1"]);
    expect(yield* follow((at) => at)).toEqual(step("0"));
    // 0, 1, 2, then 1 again.
    expect(yield* follow((at) => (at === "2" ? "1" : String(Number(at) + 1)))).toEqual(step("2"));
    expect(shown.splice(0)).toEqual(["0", "1"]);
    // A scan without an end pauses with where to resume.
    const paused = yield* follow((at) => String(Number(at) + 1));
    expect(paused.continues).toEqual({ at: String(Number(paused.title) + 1) });
    shown.length = 0;

    const reading = yield* Deferred.make<void>();
    const ended = yield* Deferred.make<void>();
    const scan = yield* followPluginScreen(
      ({ at }) =>
        at === "0"
          ? Effect.succeed(step("0", "1"))
          : Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(ended, undefined)),
            ),
      { at: "0" },
      emit,
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(reading);
    yield* Fiber.interrupt(scan);
    yield* Deferred.await(ended);
    expect(shown).toEqual(["0"]);
  }),
);

it("resumes a stopped read where its last answer ended", () => {
  const { screens } = pluginHostSurface({ featurePlugins: [plugin] }, plugin.pluginId);
  const parameters = { at: "0" };
  const locale = "de";
  const answer = { view: step("1", "2"), parameters, locale };
  const read = { parameters, locale, answer, pending: false, stopped: false, failed: false };
  const reading = (
    change: Omit<Partial<typeof read>, "answer"> & { answer?: typeof answer | null },
  ) => pluginScreenReading(screens[0]!, { ...read, ...change });
  expect(reading({ pending: true })).toEqual({ action: "stop" });
  expect(reading({ stopped: true })).toEqual({ action: "resume", from: { at: "2" } });
  expect(reading({})).toEqual({ action: "resume", from: { at: "2" } });
  expect(reading({ failed: true })).toBeNull();
  // Another search was stopped before it answered: its own start, not where the old one ended.
  const other = { at: "other" };
  expect(reading({ stopped: true, parameters: other })).toEqual({ action: "resume", from: other });
  expect(reading({ pending: true, answer: null })).toBeNull();
  // The language changed: the old answer is still up, and this read starts over.
  expect(reading({ pending: true, locale: "sv" })).toBeNull();
  expect(reading({ stopped: true, locale: "sv" })).toEqual({ action: "resume", from: parameters });
});

it("keeps model choices bound to the plugin's account-specific values", () => {
  const choice = (options: unknown[]) => {
    const view = decodeView({
      sections: [{ items: [{ kind: "choice", id: "model", label: "Model", value: "", options }] }],
    });
    const item = view.sections[0]!.items[0]!;
    if (item.kind !== "choice") throw new Error("Missing choice");
    return pluginScreenModelOptions(item);
  };
  const placeholder = { value: "", label: "Select a model" };
  const local = {
    value: "account-revision-1",
    label: "Local",
    generationModel: { instanceId: "local", model: "model-a" },
  };
  const second = {
    value: "account-revision-2",
    label: "Second",
    generationModel: { instanceId: "second", model: "model-a" },
  };
  expect(choice([placeholder, local, second])?.map((entry) => entry.value)).toEqual([
    local.value,
    second.value,
  ]);
  expect(choice([local, { ...local, value: second.value }])).toBeNull();
  expect(choice([local, { ...second, value: local.value }])).toBeNull();
  expect(choice([local, { label: "Other", value: "other" }])).toBeNull();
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

it("keeps the form only when an answer asks to correct the text as typed", () => {
  const form = (value: string, message?: { text: string; tone?: "danger" }) =>
    decodeView({
      sections: [
        { items: [{ kind: "text", text: "Summaries stopped.", tone: "danger" }] },
        {
          items: [
            ...(message ? [{ kind: "text", ...message }] : []),
            { kind: "text-input", id: "limit", label: "Requests per hour", value },
          ],
        },
      ],
    });
  const problem = { text: "Enter a whole number from 1 to 60.", tone: "danger" as const };
  const asks = (next: PluginScreenView, inputs = { limit: "72" }) =>
    pluginScreenAsksForCorrection(form("12"), inputs, next);
  expect(asks(form("72", problem))).toBe(true);
  // The user typed on, or the plugin changed the text: the native input would show something else.
  expect(asks(form("72", problem), { limit: "7" })).toBe(false);
  expect(asks(form("60", problem))).toBe(false);
  // Search results and a saved form start over, whatever another section says.
  expect(asks(form("72", { text: "3 results" }))).toBe(false);
  expect(asks(form("72"))).toBe(false);
  expect(asks({ sections: [] })).toBe(false);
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
      pluginScreenRecordKey(EnvironmentId.make("env"), screens[0]!, null, { id: "one" }),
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
