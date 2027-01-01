import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { planModeOffered } from "./commandRules.ts";
import {
  admittedPluginCommands,
  availablePluginCommands,
  commandRuntimeHandlers,
  draftRevision,
  type NativeComposerView,
  nativeCommandComposer,
  pluginCommandMount,
} from "./commands.ts";
import { pluginRuntimeContributions } from "./contributions.ts";
import { capabilityHandlers } from "./capabilities.ts";
import { createPluginRuntimeHost, type PluginRuntimeCommandResult } from "./host.ts";
import {
  type CommandMount,
  type PluginRuntimeInbound,
  type PluginRuntimeMount,
  pluginRuntimeDelivery,
} from "./protocol.ts";

/** A composer with none of web's mode, model, compact or turn controls: each answers false. */
const NO_CONTROLS = {
  chooseMode: () => false,
  chooseModel: () => false,
  compact: () => false,
  startTurn: async () => false,
};

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const models = [
  { instanceId: "codex", model: "gpt-6", label: "GPT-6" },
  { instanceId: "codex", model: "gpt-6-mini", label: "GPT-6 mini" },
];
const admitted = [{ pluginId: "example/plugin", releaseId: "1" }];

/**
 * A native composer with synthetic actions: each records what it was asked and sends nothing.
 * `view` is read on every request, so a test changes it to change the composer.
 */
function nativeComposer(overrides: Partial<NativeComposerView> = {}) {
  const view: { -readonly [K in keyof NativeComposerView]: NativeComposerView[K] } = {
    text: "Fix",
    attachmentCount: 0,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: false,
    interactionMode: "default",
    modelSelection: { instanceId: "codex", model: "gpt-6" },
    availableModels: models,
    canChoose: true,
    planModeAvailable: true,
    hasThread: true,
    compaction: { disabledReason: null },
    canStartTurn: true,
    canStartNewThread: true,
    proposedPlan: { id: "plan-1", title: "Ship it", markdown: "# Ship it" },
    ...overrides,
  };
  const calls: unknown[] = [];
  const composer = nativeCommandComposer({
    draftKey: () => "env:t",
    read: () => view,
    actions: () => ({
      write: (text) => {
        view.text = text;
      },
      submit: () => (calls.push("submit"), true),
      chooseMode: (mode) => {
        calls.push(["mode", mode]);
        view.interactionMode = mode;
        return true;
      },
      chooseModel: (choice) => (calls.push(["model", choice.model]), true),
      compact: () => (calls.push("compact"), true),
      startTurn: async (request) => (calls.push(["turn", request]), true),
    }),
  });
  return { view, calls, composer };
}

/** Connects a real runtime client to a real host over a native composer, as the WebView would. */
function connect(mount: PluginRuntimeMount, native = nativeComposer()) {
  const results: PluginRuntimeCommandResult[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({
      ...commandRuntimeHandlers,
      ...capabilityHandlers(mount, { composer: { target: () => native.composer.target() } }),
    }),
    onCommandResult: (result) => results.push(result),
    send: (message: PluginRuntimeInbound) => {
      // Round-trip through the exact script the native view injects.
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  return { client, results, ...native };
}

const mountOver = (native: ReturnType<typeof nativeComposer>): CommandMount =>
  pluginCommandMount({ id: "example/plugin/tidy" }, scope, native.composer.snapshot(), admitted);

function run(overrides: Partial<NativeComposerView> = {}) {
  const native = nativeComposer(overrides);
  return connect(mountOver(native), native);
}

const ok = { ok: true };
const refused = { ok: false, code: "refused" };
const forbidden = { ok: false, code: "forbidden" };

describe("plugin runtime commands", () => {
  it("applies a command's composer edits in order and refuses a stale revision", async () => {
    const { client, view, calls } = run();
    expect(
      await client.request("composer.appendText", { text: " the build", expectedRevision: 0 }),
    ).toEqual({ ok: true });
    expect(
      await client.request("composer.replaceText", { text: "Stale", expectedRevision: 0 }),
    ).toEqual({
      ok: false,
      code: "refused",
    });
    expect(await client.request("composer.requestSubmit", { expectedRevision: 1 })).toEqual(ok);
    expect(view.text).toBe("Fix the build");
    expect(calls).toEqual(["submit"]);
  });

  it("refuses a submit the composer cannot send", async () => {
    const native = nativeComposer();
    const { client, view, calls } = connect(mountOver(native), native);
    view.canSubmit = false;
    expect(await client.request("composer.requestSubmit", {})).toEqual(refused);
    expect(calls).toEqual([]);
  });

  it("reports one result and takes no composer edit after it", async () => {
    const { client, view, results } = run();
    client.post({ _tag: "commandResult", result: "completed" });
    client.post({ _tag: "commandResult", result: "failed" });
    expect(results).toEqual(["completed"]);
    expect(await client.request("composer.appendText", { text: "late" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(view.text).toBe("Fix");
  });

  it("refuses composer edits without a composer and from any other surface", async () => {
    const noComposer = connect(
      pluginCommandMount(
        { id: "example/plugin/tidy" },
        scope,
        { composer: null, thread: null },
        admitted,
      ),
    );
    expect(await noComposer.client.request("composer.appendText", { text: "x" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    const view = connect({
      surface: "view",
      view: "thread.linked-items",
      scope,
      data: { items: [] },
      admitted,
    });
    expect(await view.client.request("composer.replaceText", { text: "x" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    view.client.post({ _tag: "commandResult", result: "completed" });
    expect(view.results).toEqual([]);
  });

  it("lists a release's commands and offers each only where its scope is open", () => {
    const commands = pluginRuntimeContributions({
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            format: 1,
            pluginId: "example/plugin",
            releaseId: "1",
            hostApiVersion: "1",
            reactVersion: "19.3.0",
            effectVersion: "4.0.0",
            contributions: [
              { localId: "env", kind: "command", title: "Env", scope: "environment", order: 0 },
              { localId: "proj", kind: "command", title: "Project", scope: "project", order: 1 },
              { localId: "thread", kind: "command", title: "Thread", scope: "thread", order: 2 },
              { localId: "draft", kind: "command", title: "Draft", scope: "composer", order: 3 },
            ],
            artifacts: {
              web: {
                entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
                expose: "./ui",
              },
            },
          },
        },
      ],
    });
    expect(commands.map(({ id, surface }) => [id, surface])).toEqual([
      ["example/plugin/env", "command"],
      ["example/plugin/proj", "command"],
      ["example/plugin/thread", "command"],
      ["example/plugin/draft", "command"],
    ]);
    const ids = (
      at: Parameters<typeof availablePluginCommands>[1],
      open: Parameters<typeof availablePluginCommands>[2],
    ) => availablePluginCommands(commands, at, open).map(({ title }) => title);
    expect(ids(scope, { canEdit: true })).toEqual(["Env", "Project", "Thread", "Draft"]);
    expect(ids({ environmentId: "env", projectId: "p", threadId: null }, null)).toEqual([
      "Env",
      "Project",
    ]);
    expect(ids(scope, { canEdit: false })).toEqual(["Env", "Project", "Thread"]);
    // A palette has no composer, and offers nothing from a release the host does not admit.
    const admitted = (releaseId: string) =>
      admittedPluginCommands(
        commands,
        [{ pluginId: "example/plugin", releaseId }],
        scope,
        null,
      ).map(({ title }) => title);
    expect(admitted("1")).toEqual(["Env", "Project", "Thread"]);
    expect(admitted("2")).toEqual([]);
  });

  it("offers plan mode by the legacy opt-in, where the provider can plan", async () => {
    const offered = (preference: boolean, providerCanPlan: boolean, plan: boolean) =>
      planModeOffered({ preference, providerCanPlan, interactionMode: plan ? "plan" : "default" });
    // Off by default: a thread in build mode stays there.
    expect(offered(false, true, false)).toBe(false);
    expect(offered(true, true, false)).toBe(true);
    expect(offered(true, false, false)).toBe(false);
    // A thread already in plan mode keeps it offered, so a command can still leave it.
    expect(offered(false, true, true)).toBe(true);
    expect(offered(false, false, true)).toBe(false);
    const enabled = run({
      interactionMode: "default",
      planModeAvailable: offered(true, true, false),
    });
    expect(
      await enabled.client.request("composer.requestInteractionMode", { mode: "plan" }),
    ).toEqual(ok);
    expect(
      await enabled.client.request("composer.startTurn", {
        text: "Plan it",
        interactionMode: "plan",
      }),
    ).toEqual(ok);
    const off = run({ interactionMode: "default", planModeAvailable: offered(false, true, false) });
    expect(await off.client.request("composer.requestInteractionMode", { mode: "plan" })).toEqual(
      refused,
    );
    expect(
      await off.client.request("composer.requestInteractionMode", { mode: "default" }),
    ).toEqual(ok);
    expect(enabled.calls.map((call) => (Array.isArray(call) ? call[0] : call))).toEqual([
      "mode",
      "turn",
    ]);
    expect(off.calls).toEqual([["mode", "default"]]);
  });

  it("chooses a listed model and an offered mode, as web's composer does", async () => {
    const { client, calls } = run();
    expect(
      await client.request("composer.requestModelSelection", {
        choice: { instanceId: "codex", model: "gpt-6-mini" },
        expectedRevision: 0,
      }),
    ).toEqual(ok);
    expect(
      await client.request("composer.requestModelSelection", {
        choice: { instanceId: "codex", model: "unlisted" },
      }),
    ).toEqual(refused);
    expect(await client.request("composer.requestInteractionMode", { mode: "plan" })).toEqual(ok);
    expect(calls).toEqual([
      ["model", "gpt-6-mini"],
      ["mode", "plan"],
    ]);
  });

  it("refuses a choice once the user typed, while sending, or where plan mode is not offered", async () => {
    const typed = run();
    typed.view.text = "Fix it";
    expect(
      await typed.client.request("composer.requestInteractionMode", {
        mode: "default",
        expectedRevision: 0,
      }),
    ).toEqual(refused);
    const sending = run();
    sending.view.canChoose = false;
    expect(
      await sending.client.request("composer.requestModelSelection", {
        choice: { instanceId: "codex", model: "gpt-6" },
      }),
    ).toEqual(refused);
    const noPlan = run({ planModeAvailable: false });
    expect(
      await noPlan.client.request("composer.requestInteractionMode", { mode: "plan" }),
    ).toEqual(refused);
    expect([...typed.calls, ...sending.calls, ...noPlan.calls]).toEqual([]);
  });

  it("compacts only where the provider and the thread allow it", async () => {
    const ready = run();
    expect(await ready.client.request("composer.requestCompact", {})).toEqual(ok);
    expect(ready.calls).toEqual(["compact"]);
    // Mounted while compaction was unavailable: the page may not ask at all.
    expect(
      await run({ compaction: { disabledReason: "Busy" } }).client.request(
        "composer.requestCompact",
        {},
      ),
    ).toEqual(forbidden);
    expect(await run({ compaction: null }).client.request("composer.requestCompact", {})).toEqual(
      forbidden,
    );
    // Became unavailable after the command started.
    const busy = run();
    busy.view.compaction = { disabledReason: "Busy" };
    expect(await busy.client.request("composer.requestCompact", {})).toEqual(refused);
    expect(busy.calls).toEqual([]);
  });

  it("starts a turn with trimmed text and leaves the draft alone", async () => {
    const { client, calls, view } = run();
    expect(
      await client.request("composer.startTurn", {
        text: "  Run the tests  ",
        interactionMode: "plan",
      }),
    ).toEqual(ok);
    expect(calls).toEqual([
      [
        "turn",
        {
          text: "Run the tests",
          interactionMode: "plan",
          implementsPlanId: null,
          newThreadTitle: null,
        },
      ],
    ]);
    expect(view.text).toBe("Fix");
  });

  it("implements only this thread's active plan, here or in a new thread", async () => {
    const { client, calls } = run();
    expect(
      await client.request("composer.startTurn", { text: "Build it", implementsPlanId: "plan-1" }),
    ).toEqual(ok);
    expect(
      await client.request("composer.startTurn", {
        text: "Build it",
        implementsPlanId: "plan-1",
        newThread: { title: "  Build  " },
      }),
    ).toEqual(ok);
    // An older plan, another thread's plan, or a plan while the thread works is not this one.
    expect(
      await client.request("composer.startTurn", { text: "Build it", implementsPlanId: "plan-0" }),
    ).toEqual(refused);
    expect(
      await run({ proposedPlan: null }).client.request("composer.startTurn", {
        text: "Build it",
        implementsPlanId: "plan-1",
      }),
    ).toEqual(refused);
    expect(calls).toEqual([
      [
        "turn",
        {
          text: "Build it",
          interactionMode: null,
          implementsPlanId: "plan-1",
          newThreadTitle: null,
        },
      ],
      [
        "turn",
        {
          text: "Build it",
          interactionMode: null,
          implementsPlanId: "plan-1",
          newThreadTitle: "Build",
        },
      ],
    ]);
  });

  it("refuses turns the composer cannot start", async () => {
    const { client, calls, view } = run();
    expect(await client.request("composer.startTurn", { text: "   " })).toEqual(refused);
    view.canStartNewThread = false;
    expect(
      await client.request("composer.startTurn", { text: "Go", newThread: { title: "Elsewhere" } }),
    ).toEqual(refused);
    view.planModeAvailable = false;
    expect(
      await client.request("composer.startTurn", { text: "Go", interactionMode: "plan" }),
    ).toEqual(refused);
    view.canStartTurn = false;
    expect(await client.request("composer.startTurn", { text: "Go" })).toEqual(refused);
    expect(calls).toEqual([]);
    expect(
      await run({ hasThread: false }).client.request("composer.startTurn", { text: "Go" }),
    ).toEqual(forbidden);
  });

  it("lets a new thread's draft choose its mode and model, but never compact or start a turn", async () => {
    // A draft the native composer reports as able to compact and start turns: no thread still wins.
    const draft = run({
      hasThread: false,
      compaction: { disabledReason: null },
      canStartTurn: true,
    });
    expect(
      await draft.client.request("composer.requestModelSelection", {
        choice: { instanceId: "codex", model: "gpt-6-mini" },
      }),
    ).toEqual(ok);
    // Plan follows the legacy plan-mode preference the composer reports, as it does in a thread.
    expect(await draft.client.request("composer.requestInteractionMode", { mode: "plan" })).toEqual(
      ok,
    );
    expect(await draft.client.request("composer.requestCompact", {})).toEqual(forbidden);
    expect(await draft.client.request("composer.startTurn", { text: "Go" })).toEqual(forbidden);
    expect(draft.calls).toEqual([
      ["model", "gpt-6-mini"],
      ["mode", "plan"],
    ]);
    // A draft whose composer cannot hold plan mode takes only the default mode.
    const noPlan = run({ hasThread: false, planModeAvailable: false });
    expect(
      await noPlan.client.request("composer.requestInteractionMode", { mode: "plan" }),
    ).toEqual(refused);
    expect(
      await noPlan.client.request("composer.requestInteractionMode", { mode: "default" }),
    ).toEqual(ok);
    expect(noPlan.calls).toEqual([["mode", "default"]]);
  });

  it("refuses an action the native composer has no control for", async () => {
    const native = nativeComposer();
    const bare = nativeCommandComposer({
      draftKey: () => "env:t",
      read: () => native.view,
      actions: () => ({ ...NO_CONTROLS, write: () => {}, submit: () => false }),
    });
    const handlers = bare.handlers();
    expect(handlers["composer.requestInteractionMode"]({ mode: "default" })).toBe(false);
    expect(
      handlers["composer.requestModelSelection"]({
        choice: { instanceId: "codex", model: "gpt-6" },
      }),
    ).toBe(false);
    expect(handlers["composer.requestCompact"]({})).toBe(false);
    expect(await handlers["composer.startTurn"]({ text: "Go" })).toBe(false);
  });

  it("advances a native draft's revision only when its text changes", () => {
    const revision = draftRevision();
    expect([revision("a"), revision("a"), revision("ab"), revision("ab"), revision("a")]).toEqual([
      0, 0, 1, 1, 2,
    ]);
  });
});
