import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { PluginScreenView } from "@t3tools/contracts/pluginScreens";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { describe, expect, it } from "effect-rstest";
import { rs } from "@rstest/core";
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
  loadPluginVisual,
  pluginVisualUpdate,
  pluginHostSurface,
  linkedPluginScreen,
  pluginScreenAccessKey,
  pluginScreenAsksForCorrection,
  pluginScreenBesideError,
  pluginScreenChangeOf,
  type PluginScreenEntry,
  pluginScreenEntries,
  currentPluginScreenTarget,
  pluginScreenForTarget,
  pluginScreenModelOptions,
  pluginRequestThread,
  pluginScreenReading,
  reopenPluginScreen,
  pluginScreenRecordKey,
  pluginSidebarEntries,
  pluginSurfaceUsesProjects,
  pluginThreadMenuEntries,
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

it("only loads a visual from the running installation, with verified bytes and inert JSON", async () => {
  const webInventory = "a".repeat(64);
  const { screens } = pluginHostSurface(
    { featurePlugins: [{ ...plugin, webInventory }] },
    plugin.pluginId,
  );
  const screen = screens[0]!;
  const sha256 = "3caa5a334172a7c462db6228b0039a93794c86a0465fa06c6efa085a15677c89";
  const data = JSON.stringify({ name: "</script><script>bad()</script>" });
  const visual = { sha256, data };
  expect(
    decodeView({ sections: [], visual: { ...visual, url: "https://elsewhere/" } }).visual,
  ).toEqual(visual);
  for (const invalid of [
    { ...visual, sha256: "a" },
    { sha256, data: "0".repeat(32_769) },
  ]) {
    expect(() => decodeView({ sections: [], visual: invalid })).toThrow();
  }
  const signal = new AbortController().signal;
  const fetchScript = rs.fn(async () => new Response("window.render()"));
  rs.stubGlobal("fetch", fetchScript);
  try {
    const host = "https://paired.test";
    await expect(
      loadPluginVisual(host, { ...screen, localId: "../other" }, visual, signal),
    ).rejects.toThrow();
    await expect(
      loadPluginVisual(
        host,
        { ...screen, source: { ...screen.source, webInventory: "bad" } },
        visual,
        signal,
      ),
    ).rejects.toThrow();
    expect(fetchScript).not.toHaveBeenCalled();
    const page = await loadPluginVisual(host, screen, visual, signal);
    expect(fetchScript).toHaveBeenCalledWith(
      `${host}/federation/installed/${webInventory}/web/search.visual.js`,
      { signal, credentials: "omit", redirect: "error" },
    );
    expect(page).toContain("default-src 'none'");
    expect(page).toContain("window.render()");
    expect(page).not.toContain("<script>bad()");
    expect(pluginVisualUpdate(data)).not.toContain("</script>");
    await expect(
      loadPluginVisual(host, screen, { ...visual, sha256: webInventory }, signal),
    ).rejects.toThrow();
  } finally {
    rs.unstubAllGlobals();
  }
});

it("keeps the readable fallback with bounded plugin status and metrics", () => {
  const metric = { label: "Open", value: "12" };
  const presentation = { icon: "group", status: "active", badge: "Working", metrics: [metric] };
  const view = (metadata: unknown) => ({
    sections: [
      {
        items: [
          { kind: "text", text: "12 tasks open", presentation: metadata },
          { kind: "link", label: "Details", screenId: "tasks", presentation: metadata },
        ],
      },
    ],
  });
  expect(decodeView(view(presentation))).toEqual(view(presentation));
  for (const invalid of [
    { metrics: [] },
    { metrics: Array.from({ length: 5 }, () => ({ ...metric })) },
    { badge: "x".repeat(49) },
    { icon: "unknown" },
  ]) {
    expect(() => decodeView(view(invalid))).toThrow();
  }
});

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

describe("plugin screen entries", () => {
  const environmentId = EnvironmentId.make("remote");
  const projectId = ProjectId.make("checkout");
  const context = { environmentId, projectId };
  const search = {
    localId: "search",
    title: "Search",
    operationId: "all",
    placements: ["sidebar", "composer-actions"],
  } as const;
  const notes = {
    localId: "notes",
    title: "Notes",
    operationId: "here",
    placements: ["sidebar", "thread-actions"],
  } as const;
  const placed = {
    ...plugin,
    operations: [
      ...plugin.operations,
      { localId: "here", version: "1", scope: "project", access: "read" },
    ],
    screens: [
      search,
      notes,
      { ...search, localId: "detail", linkOnly: true },
      { ...search, localId: "missing", operationId: "gone" },
      { ...search, localId: "thread", operationId: "thread" },
      { localId: "settings", title: "Settings", operationId: "all" },
    ],
  } as const;
  const config = { environment: { environmentId }, featurePlugins: [placed] };

  it("offers each declared read in its own scope and keeps the selected checkout", () => {
    const entries = pluginScreenEntries(config, "sidebar", context);
    expect(entries.map(({ title }) => title)).toEqual(["Search", "Notes"]);
    const [all, here] = entries;
    expect(all!.target).toEqual({
      environmentId,
      pluginId: plugin.pluginId,
      screenId: "search",
      releaseId: "v1",
      generation: "one",
      placement: "sidebar",
    });
    expect(here!.target).toEqual({ ...all!.target, screenId: "notes", projectId });
    const withProjectView = {
      ...config,
      featurePlugins: [
        {
          ...placed,
          screens: [
            ...placed.screens,
            { ...notes, localId: "map", placements: ["sidebar"] as const },
          ],
        },
      ],
    };
    expect(
      pluginThreadMenuEntries(withProjectView, "thread-actions", context).map(({ target }) => [
        target.screenId,
        target.placement,
        target.projectId,
      ]),
    ).toEqual([
      ["notes", "thread-actions", projectId],
      ["map", "sidebar", projectId],
    ]);
    expect(pluginScreenForTarget(config, all!.target)?.scope).toBe("environment");
    expect(pluginScreenForTarget(config, here!.target)?.scope).toBe("project");
    const detail = linkedPluginScreen(here!.target, pluginScreenForTarget(config, here!.target)!, {
      screenId: "detail",
      parameters: { item: "one" },
    });
    expect(pluginScreenForTarget(config, detail)?.localId).toBe("detail");
    expect(
      pluginScreenForTarget({ featurePlugins: [{ ...placed, generation: "two" }] }, detail),
    ).toBeUndefined();
    expect(pluginScreenEntries(config, "sidebar", { environmentId, projectId: null })).toEqual([
      all,
    ]);
    expect(
      pluginScreenEntries(config, "thread-actions", { environmentId, projectId: null }),
    ).toEqual([]);
    expect(
      pluginScreenEntries(config, "composer-actions", context).map((entry) => entry.title),
    ).toEqual(["Search"]);
    const other = ProjectId.make("other");
    const [otherAll, otherHere] = pluginScreenEntries(config, "sidebar", {
      environmentId,
      projectId: other,
    });
    expect(otherAll).toEqual(all);
    expect(otherHere!.target.projectId).toBe(other);
    expect(otherHere!.id).not.toBe(here!.id);
  });

  it("lists a screen with a live view once in every menu, with the thread whose menu it is", () => {
    const world = { ...notes, localId: "world", title: "World", view: true } as const;
    const withView = { ...config, featurePlugins: [{ ...placed, screens: [notes, world] }] };
    const threadId = ThreadId.make("thread");
    const listed = (entries: ReadonlyArray<PluginScreenEntry>) =>
      entries
        .filter(({ target }) => target.screenId === "world")
        .map(({ target, view }) => [target.placement, target.threadId, view]);
    const inThread = { ...context, threadId };
    expect(listed(pluginThreadMenuEntries(withView, "thread-actions", inThread))).toEqual([
      ["thread-actions", threadId, true],
    ]);
    const sidebarOnly = { ...world, placements: ["sidebar"] as const };
    const shortcut = { ...withView, featurePlugins: [{ ...placed, screens: [sidebarOnly] }] };
    expect(listed(pluginThreadMenuEntries(shortcut, "thread-actions", inThread))).toEqual([
      ["sidebar", threadId, true],
    ]);
    const member = { id: projectId, title: "App", workspaceRoot: "/src/app" };
    const scopes = [
      { environmentId, environmentLabel: "Here", config: withView, members: [member] },
    ];
    expect(listed(pluginSidebarEntries(scopes))).toEqual([["sidebar", undefined, true]]);
    // A screen without a live view keeps today's target.
    const [other] = pluginThreadMenuEntries(withView, "thread-actions", inThread);
    expect(other).toEqual(pluginThreadMenuEntries(withView, "thread-actions", context)[0]);
  });

  it("gives an open live view its new thread instead of stacking a second one", () => {
    const target = (threadId: string) => ({
      environmentId,
      pluginId: plugin.pluginId,
      screenId: "world",
      projectId,
      releaseId: "v1",
      generation: "one",
      threadId: ThreadId.make(threadId),
    });
    const home = { key: "home", name: "Home" };
    const world = { key: "world", name: "Screen", params: target("a") };
    const detail = { key: "detail", name: "Screen", params: { ...target("a"), parameters: {} } };
    const thread = { key: "thread", name: "Thread", params: { threadId: "b" } };
    const stack = { key: "stack", index: 3, routes: [home, world, detail, thread] };
    expect(reopenPluginScreen(stack, "Screen", target("b"))).toEqual({
      key: "stack",
      index: 1,
      routes: [home, { ...world, params: target("b") }],
    });
    for (const routes of [
      [home, detail, thread],
      [home, { ...world, name: "Other" }],
    ])
      expect(reopenPluginScreen({ ...stack, routes }, "Screen", target("b"))).toBeNull();
  });

  it("opens a request row's thread only when this client lists it in that project", () => {
    const threadId = ThreadId.make("asking");
    const request = { threadId, requestId: RuntimeRequestId.make("ask") };
    const other = ProjectId.make("other");
    const projectOf = (id: string) => (id === "asking" ? projectId : null);
    const opens = (link: Parameters<typeof pluginRequestThread>[1]) =>
      pluginRequestThread({ ...context, pluginId: "p", screenId: "s" }, link, projectOf);
    expect(opens({ request })).toEqual({ environmentId, threadId });
    expect(opens({ request: { ...request, projectId } })).toEqual({ environmentId, threadId });
    expect(opens({ request: { ...request, projectId: other } })).toBeNull();
    expect(opens({ request: { ...request, threadId: ThreadId.make("gone") } })).toBeNull();
    expect(opens({})).toBeNull();
  });

  it("lists the same sidebar screens on every mobile client for a scope", () => {
    const checkout = { id: projectId, title: "App", workspaceRoot: "/src/app" };
    const second = { id: ProjectId.make("second"), title: "App", workspaceRoot: "/src/app-2" };
    const other = EnvironmentId.make("laptop");
    const laptop = { environment: { environmentId: other }, featurePlugins: [placed] };
    const listed = (scopes: Parameters<typeof pluginSidebarEntries>[0]) =>
      pluginSidebarEntries(scopes).map(({ title, subtitle, target }) => [
        title,
        subtitle,
        target.environmentId,
        target.projectId ?? null,
      ]);
    const remote = { environmentId, environmentLabel: "Remote", config };
    const away = { environmentId: other, environmentLabel: "Laptop", config: laptop };

    // A whole environment offers only its environment screens.
    expect(listed([{ ...remote, members: [null] }])).toEqual([
      ["Search", "Remote", environmentId, null],
    ]);
    // One member per environment is named by title, even when the project spans environments.
    expect(
      listed([
        { ...remote, members: [checkout] },
        { ...away, members: [checkout] },
      ]),
    ).toEqual([
      ["Search", "Remote", environmentId, null],
      ["Notes", "Remote · App", environmentId, projectId],
      ["Search", "Laptop", other, null],
      ["Notes", "Laptop · App", other, projectId],
    ]);
    // Several members on one environment share its environment screen and are named by folder.
    expect(listed([{ ...remote, members: [checkout, second] }])).toEqual([
      ["Search", "Remote", environmentId, null],
      ["Notes", "Remote · /src/app", environmentId, projectId],
      ["Notes", "Remote · /src/app-2", environmentId, second.id],
    ]);
    // A scratch member offers no project screens but still counts toward naming by folder.
    expect(listed([{ ...remote, members: [null, checkout] }])).toEqual([
      ["Search", "Remote", environmentId, null],
      ["Notes", "Remote · /src/app", environmentId, projectId],
    ]);
    // A config for another environment offers nothing there.
    expect(listed([{ ...remote, config: laptop, members: [checkout] }])).toEqual([]);
  });

  it("rejects stale destinations when a plugin leaves, restarts or changes what it offers", () => {
    const [entry] = pluginScreenEntries(config, "thread-actions", context);
    const { target } = entry!;
    const { generation: _, ...starting } = placed;
    for (const featurePlugins of [
      [],
      [starting],
      [{ ...placed, available: false }],
      [placed, placed],
      [{ ...placed, screens: [notes, notes] }],
      [{ ...placed, operations: [...placed.operations, ...placed.operations] }],
      [{ ...placed, screens: [{ ...notes, linkOnly: true }] }],
      [{ ...placed, screens: [search] }],
    ] as const) {
      expect(pluginScreenEntries({ featurePlugins }, "thread-actions", context)).toEqual([]);
      expect(pluginScreenForTarget({ featurePlugins }, target)).toBeUndefined();
    }
    for (const update of [{ generation: "two" }, { releaseId: "v2" }]) {
      const restarted = { featurePlugins: [{ ...placed, ...update }] };
      const [fresh] = pluginScreenEntries(restarted, "thread-actions", context);
      expect(fresh!.id).toBe(entry!.id);
      expect(pluginScreenForTarget(restarted, target)).toBeUndefined();
      expect(pluginScreenForTarget(restarted, fresh!.target)?.localId).toBe("notes");
    }
    // A live view goes on when its release restarts, and nowhere else.
    const viewed = { ...placed, screens: [{ ...notes, view: true as const }] };
    const again = { featurePlugins: [{ ...viewed, generation: "two" }] };
    expect(pluginScreenForTarget(again, target)?.source.generation).toBe("two");
    expect(pluginScreenForTarget(again, { ...target, parameters: {} })).toBeUndefined();
    const updated = { featurePlugins: [{ ...viewed, releaseId: "v2", generation: "three" }] };
    expect(pluginScreenForTarget(updated, target)).toBeUndefined();
    expect(currentPluginScreenTarget(updated, target)).toMatchObject({
      projectId,
      releaseId: "v2",
      generation: "three",
    });
    const { projectId: _project, ...withoutProject } = target;
    expect(pluginScreenForTarget(config, withoutProject)).toBeUndefined();
    expect(
      pluginScreenForTarget(config, { ...target, screenId: "search", placement: "sidebar" }),
    ).toBeUndefined();
    expect(
      pluginScreenForTarget(config, { ...target, placement: "composer-actions" }),
    ).toBeUndefined();
    const other = EnvironmentId.make("other");
    expect(pluginScreenEntries(config, "sidebar", { environmentId: other, projectId })).toEqual([]);
    expect(pluginScreenForTarget(config, { ...target, environmentId: other })).toBeUndefined();
  });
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
