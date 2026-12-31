import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  createPluginRuntimeHost,
  type PluginRuntimeCommandResult,
} from "@t3tools/client-runtime/pluginRuntime/host";
import {
  commandRuntimeHandlers,
  nativeCommandComposer,
  pluginCommandMount,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import {
  pluginRuntimeDelivery,
  type FilePreviewMount,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { extensionSettingKey } from "@t3tools/client-runtime/pluginCatalog/extensionSettings";
import {
  answerFeatureInvoke,
  featureBridgeContext,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import {
  settingsPageHandlers,
  settingsPageMount,
  settingsPageRefresh,
} from "@t3tools/client-runtime/pluginRuntime/settingsPage";
import {
  settingsSectionComposition,
  settingsSectionMount,
} from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import type { SettingsSectionSlot } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { type FeatureClient, useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type { PluginPageProps, UiCommandInvocation } from "@t3tools/plugin-api/ui";
import type {
  ComposerUiRegistry,
  RegisteredUiCommand,
  RegisteredUiView,
} from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";

import * as Schema from "effect/Schema";
import { useLayoutEffect, type ComponentType } from "react";

import { act, render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

function command(execute: (invocation: UiCommandInvocation) => void | Promise<void>) {
  return {
    id: "example/plugin/tidy",
    pluginId: "example/plugin",
    releaseId: "1",
    instanceId: 1,
    title: "Tidy",
    scope: "composer",
    searchTerms: [],
    execute,
  } satisfies RegisteredUiCommand;
}

/** The runtime page and a native host over one draft, joined as the WebView joins them. */
async function run(entry: RegisteredUiCommand, releaseId = "1") {
  // A native composer whose actions record what they were asked and send nothing.
  const draft: { text: string; sent: number; calls: unknown[] } = {
    text: "Fix",
    sent: 0,
    calls: [],
  };
  const native = nativeCommandComposer({
    draftKey: () => "env:t",
    read: () => ({
      text: draft.text,
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      modelSelection: { instanceId: "codex", model: "gpt-6" },
      availableModels: [{ instanceId: "codex", model: "gpt-6-mini", label: "GPT-6 mini" }],
      canChoose: true,
      planModeAvailable: false,
      hasThread: true,
      compaction: { disabledReason: null },
      canStartTurn: true,
      canStartNewThread: false,
      proposedPlan: null,
    }),
    actions: () => ({
      write: (text) => (draft.text = text),
      submit: () => ((draft.sent += 1), true),
      chooseModel: (choice) => (draft.calls.push(["model", choice.model]), true),
      compact: () => (draft.calls.push("compact"), true),
      startTurn: async ({ text }) => (draft.calls.push(["turn", text]), true),
    }),
  });
  const results: PluginRuntimeCommandResult[] = [];
  const mount = pluginCommandMount(
    { id: entry.id },
    { environmentId: "env", projectId: "p", threadId: "t" },
    native.snapshot(),
    [{ pluginId: "example/plugin", releaseId }],
  );
  let client: ReturnType<typeof createPluginRuntimeClient>;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => commandRuntimeHandlers,
    composer: () => native.handlers(),
    onCommandResult: (result) => {
      results.push(result);
      settle();
    },
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: (state) => {
      if (state.status === "failed") settle();
    },
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  const registry = { getSnapshot: () => ({ commands: [entry] }) } as unknown as ComposerUiRegistry;
  await using _screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  await settled;
  return { draft, results };
}

describe("plugin runtime commands", () => {
  it("runs a command against the native draft and reports how it ended", async () => {
    const { draft, results } = await run(
      command(({ actions, composer: snapshot }) => {
        actions?.appendText(" the build", { expectedRevision: snapshot!.revision });
        actions?.requestSubmit({ expectedRevision: 1 });
      }),
    );
    expect(draft).toMatchObject({ text: "Fix the build", sent: 1 });
    expect(results).toEqual(["completed"]);
  });

  it("reports a command that throws as failed", async () => {
    const { results } = await run(
      command(() => {
        throw new Error("boom");
      }),
    );
    expect(results).toEqual(["failed"]);
  });

  it("runs no command from a release the host did not admit", async () => {
    const { draft, results } = await run(
      command(({ actions }) => void actions?.replaceText("Hijacked")),
      "2",
    );
    expect(draft.text).toBe("Fix");
    expect(results).toEqual([]);
  });

  it("chooses a model, compacts and starts a turn through the native host", async () => {
    const answers: unknown[] = [];
    const { draft, results } = await run(
      command(async ({ actions, composer: snapshot, scope }) => {
        answers.push(
          snapshot?.availableModels.map(({ label }) => label),
          scope.threadId,
        );
        answers.push(actions?.requestModelSelection({ instanceId: "codex", model: "gpt-6-mini" }));
        answers.push(actions?.requestCompact());
        answers.push(await actions?.startTurn({ text: " Run the tests " }));
        // Native composers implement no proposed plan, so the turn is refused.
        answers.push(await actions?.startTurn({ text: "Build it", implementsPlanId: "plan-1" }));
        answers.push(actions?.requestInteractionMode("plan"));
      }),
    );
    expect(results).toEqual(["completed"]);
    expect(answers).toEqual([["GPT-6 mini"], "t", true, true, true, false, false]);
    expect(draft).toEqual({
      text: "Fix",
      sent: 0,
      calls: [["model", "gpt-6-mini"], "compact", ["turn", "Run the tests"]],
    });
  });
});

/** The runtime page answering one intent mount, joined to a real host as the WebView joins them. */
async function check(registry: Pick<ComposerUiRegistry, "prepare" | "validate">) {
  const mount = {
    surface: "composer.intent",
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    composer: {
      draftKey: "env:t",
      revision: 0,
      text: "Fix it",
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      planModeAvailable: false,
      modelSelection: null,
      availableModels: [],
    },
    submissionTarget: "provider-turn",
    prepare: true,
    admitted: [{ pluginId: "example/plugin", releaseId: "1" }],
  } as const;
  const answers: unknown[] = [];
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => commandRuntimeHandlers,
    onIntentResult: (result) => {
      answers.push(result);
      settle();
    },
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: (state) => {
      if (state.status === "failed") {
        answers.push("failed");
        settle();
      }
    },
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  await using _screen = await render(
    <PluginRuntimeSurface
      bridge={client}
      mount={mount}
      registry={{ getSnapshot: () => ({}), ...registry } as unknown as ComposerUiRegistry}
      locale="en"
    />,
  );
  await settled;
  return answers;
}

describe("plugin runtime composer intent", () => {
  it("answers a send with the prepared text, and fails closed when a hook throws", async () => {
    expect(
      await check({
        prepare: (intent) => ({
          decision: "allow",
          intent: { ...intent, snapshot: { ...intent.snapshot, text: "Fix it [T-1]" } },
          isCurrent: () => true,
        }),
        validate: () => ({ decision: "allow" }),
      }),
    ).toEqual([{ decision: "allow", text: "Fix it [T-1]" }]);
    expect(
      await check({
        prepare: (intent) => ({ decision: "allow", intent, isCurrent: () => true }),
        validate: () => {
          throw new Error("boom");
        },
      }),
    ).toEqual(["failed"]);
  });
});

describe("plugin runtime file preview", () => {
  const view = (localId: string, kind: RegisteredUiView["kind"], text: string, selected = true) =>
    ({
      id: `acme/lens/${localId}`,
      pluginId: "acme/lens",
      releaseId: "1",
      instanceId: 1,
      surface: "file.preview",
      kind,
      selected,
      Component: (props: {
        readonly Original?: ComponentType;
        readonly data: { path: string };
      }) => {
        const Original = props.Original;
        return (
          <section aria-label={text}>
            {text} {props.data.path}
            {Original ? <Original /> : null}
          </section>
        );
      },
    }) as unknown as RegisteredUiView;
  // One snapshot object, as a registry hands out between changes.
  const snapshot = {
    views: [
      view("frame", "view.decorator", "Lens frame"),
      view("swap", "view.replacement", "Unlisted replacement"),
      view("note", "view.contribution", "Contribution"),
    ],
  };
  const registry = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;

  it("draws web's source viewer inside the listed decorator, and no contribution or unlisted view", async () => {
    const mount: FilePreviewMount = {
      surface: "file.preview",
      view: "file.preview",
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
      data: { path: "src/lib.ts", text: "export const answer = 42;\n", initialLine: null },
      views: [{ contributionId: "acme/lens/frame", pluginId: "acme/lens", releaseId: "1" }],
      canQuote: false,
    };
    const posted: string[] = [];
    const client = createPluginRuntimeClient((message) => {
      posted.push(message._tag);
    });
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    const frame = screen.getByRole("region", { name: "Lens frame" });
    await expect.element(frame).toContainText("Lens frame src/lib.ts");
    await expect.element(screen.getByText("Unlisted replacement")).not.toBeAttached();
    await expect.element(screen.getByText("Contribution")).not.toBeAttached();
    // Web's viewer is the original inside the frame, and the page tells the host it mounted.
    await expect
      .poll(() =>
        document.querySelector('section[aria-label="Lens frame"] .file-preview-virtualizer'),
      )
      .not.toBeNull();
    expect(posted).toEqual(["mounted"]);
  });

  it("reports itself unavailable when none of the listed views is registered", async () => {
    const posted: string[] = [];
    const client = createPluginRuntimeClient((message) => {
      posted.push(message._tag === "failed" ? `failed:${message.reason}` : message._tag);
    });
    const mount: FilePreviewMount = {
      surface: "file.preview",
      view: "file.preview",
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
      data: { path: "src/lib.ts", text: "x", initialLine: null },
      views: [{ contributionId: "acme/lens/frame", pluginId: "acme/lens", releaseId: "2" }],
      canQuote: false,
    };
    await using _screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    await expect.poll(() => posted).toEqual(["failed:unavailable"]);
  });

  /** One file mount listing `localIds`, rendered over a registry of exactly `views`. */
  async function replacement(views: ReadonlyArray<RegisteredUiView>) {
    const own = { views };
    const posted: string[] = [];
    const client = createPluginRuntimeClient((message) => {
      posted.push(message._tag === "failed" ? `failed:${message.reason}` : message._tag);
    });
    const mount: FilePreviewMount = {
      surface: "file.preview",
      view: "file.preview",
      scope: { environmentId: "env", projectId: "p", threadId: "t" },
      data: { path: "src/lib.ts", text: "export const answer = 42;\n", initialLine: null },
      views: [{ contributionId: "acme/lens/swap", pluginId: "acme/lens", releaseId: "1" }],
      canQuote: false,
    };
    const screen = await render(
      <PluginRuntimeSurface
        bridge={client}
        mount={mount}
        registry={
          {
            subscribe: () => () => {},
            getSnapshot: () => own,
            reportRenderFailure: () => {},
          } as unknown as ComposerUiRegistry
        }
        locale="en"
      />,
    );
    return { screen, posted };
  }

  it("draws the selected replacement in place of the viewer", async () => {
    const { screen, posted } = await replacement([
      view("swap", "view.replacement", "Lens swap", true),
    ]);
    await using _screen = screen;
    await expect
      .element(screen.getByRole("region", { name: "Lens swap" }))
      .toContainText("Lens swap src/lib.ts");
    expect(posted).toEqual(["mounted"]);
  });

  it("keeps the native viewer when the only listed replacement is not selected", async () => {
    const { screen, posted } = await replacement([
      view("swap", "view.replacement", "Lens swap", false),
    ]);
    await using _screen = screen;
    await expect.poll(() => posted).toEqual(["failed:unavailable"]);
    await expect.element(screen.getByText("Lens swap")).not.toBeAttached();
  });
});

const PAGE = "t3/notes/preferences";
const release = { pluginId: "t3/notes", releaseId: "r1", hostApiVersion: "1" };
const limit: PluginSettingField = {
  id: "limit",
  label: "Limit",
  kind: "number",
  default: 5,
  scopes: ["environment", "project"],
};
const usage = defineFeatureOperation({
  localId: "usage",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({ q: Schema.Number }),
  output: Schema.Struct({ count: Schema.Number }),
  error: Schema.Unknown,
});
const featureConfig = {
  environment: { environmentId: "env" },
  featurePlugins: [
    {
      ...release,
      available: true,
      generation: "g1",
      operations: [{ localId: "usage", version: "1", scope: "project", access: "read" }],
    },
  ],
} as unknown as NonNullable<Parameters<typeof featureBridgeContext>[0]["config"]>;

/** What the plugin's page last received, so a test acts as the plugin would. */
const latest: {
  current: { readonly props: PluginPageProps; readonly feature: FeatureClient } | null;
} = { current: null };
function Preferences(props: PluginPageProps) {
  const feature = useFeatureClient();
  useLayoutEffect(() => {
    latest.current = { props, feature };
  });
  const state = props.settings?.get("limit");
  return <output aria-label="Limit">{`${String(state?.value)}:${state?.source}`}</output>;
}

/** The environment's saved settings, kept and answered as the server does. */
function server(saved: Record<string, ExtensionSettingValue>) {
  return {
    saved,
    save(patch: ServerSettingsPatch) {
      const next = { ...this.saved };
      for (const [key, value] of Object.entries(patch.extensionSettings ?? {}))
        if (value === null) delete next[key];
        else next[key] = value;
      this.saved = next;
    },
  };
}

/** A settings page in the runtime and a native host over one environment, joined as the WebView joins them. */
async function openSettingsPage(store: ReturnType<typeof server>, projectId: ProjectId | null) {
  const opened: string[] = [];
  const feature = featureBridgeContext({
    owner: { environmentId: "env", projectId, threadId: null },
    config: featureConfig,
    admitted: [{ pluginId: release.pluginId, releaseId: release.releaseId }],
    canRead: true,
    canReadFiles: false,
  });
  const mount = settingsPageMount({
    contributionId: PAGE,
    environmentId: "env",
    projectId,
    fields: [limit],
    saved: store.saved,
    writable: true,
    feature,
  });
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({
      "feature.invoke": (params, signal) =>
        answerFeatureInvoke(feature ?? null, params, signal, async (sent) => ({
          ok: true,
          value: { count: (sent.input as { q: number }).q + 1 },
        })),
      ...settingsPageHandlers({
        mount,
        permitted: () => true,
        persist: async (patch) => (store.save(patch), store.saved),
        open: (pageId) => (opened.push(pageId), true),
      }),
    }),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  const registry = {
    getSnapshot: () => ({
      settingsPages: [
        {
          id: PAGE,
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          instanceId: 1,
          title: "Preferences",
          searchTerms: [],
          fields: [limit],
          Component: Preferences,
        },
      ],
    }),
  } as unknown as ComposerUiRegistry;
  const screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  return {
    screen,
    opened,
    shown: () => screen.getByRole("status", { name: "Limit" }),
    /** What the native client does after a save from any client. */
    refresh: () => act(() => host.settings(settingsPageRefresh(mount, store.saved))),
    settings: () => latest.current!.props.settings!,
  };
}

describe("plugin runtime settings pages", () => {
  it("saves, resets and reopens a project page, and shows another client's saves", async () => {
    const project = ProjectId.make("p");
    const store = server({ [extensionSettingKey(PAGE, "limit", null)]: 8 });
    const page = await openSettingsPage(store, project);
    await using _screen = page.screen;
    await expect.element(page.shown()).toHaveText("8:environment");
    expect(await act(() => page.settings().set("limit", 3))).toBe(true);
    await expect.element(page.shown()).toHaveText("3:project");
    // Another client changes the environment's value; this project's own value still wins.
    store.save({ extensionSettings: { [extensionSettingKey(PAGE, "limit", null)]: 9 } });
    await page.refresh();
    await expect.element(page.shown()).toHaveText("3:project");
    expect(await act(() => page.settings().reset("limit"))).toBe(true);
    await expect.element(page.shown()).toHaveText("9:environment");
    await page.screen.unmount();
    const reopened = await openSettingsPage(store, project);
    await using _reopened = reopened.screen;
    await expect.element(reopened.shown()).toHaveText("9:environment");
  });

  it("saves, resets and reopens an environment page, and shows another client's saves", async () => {
    const store = server({
      [extensionSettingKey(PAGE, "limit", null)]: 8,
      [extensionSettingKey(PAGE, "limit", ProjectId.make("p"))]: 2,
    });
    const page = await openSettingsPage(store, null);
    await using _screen = page.screen;
    await expect.element(page.shown()).toHaveText("8:environment");
    store.save({ extensionSettings: { [extensionSettingKey(PAGE, "limit", null)]: 4 } });
    await page.refresh();
    await expect.element(page.shown()).toHaveText("4:environment");
    expect(await act(() => page.settings().set("limit", 6))).toBe(true);
    await expect.element(page.shown()).toHaveText("6:environment");
    expect(await act(() => page.settings().reset("limit"))).toBe(true);
    await expect.element(page.shown()).toHaveText("5:default");
    // The project's own value was never the environment page's to change.
    expect(store.saved).toEqual({ [extensionSettingKey(PAGE, "limit", ProjectId.make("p"))]: 2 });
    await page.screen.unmount();
    const reopened = await openSettingsPage(store, null);
    await using _reopened = reopened.screen;
    await expect.element(reopened.shown()).toHaveText("5:default");
  });

  it("reads its own release in its project and opens only its own plugin's pages", async () => {
    const page = await openSettingsPage(server({}), ProjectId.make("p"));
    await using _screen = page.screen;
    await expect.element(page.shown()).toHaveText("5:default");
    const { props, feature } = latest.current!;
    const project = { type: "project", environmentId: "env", projectId: "p" } as const;
    expect(await feature.invoke(release, usage, { q: 1 }, { scope: project })).toEqual({
      ok: true,
      value: { count: 2 },
    });
    expect(
      await feature.invoke(release, usage, { q: 1 }, { scope: { ...project, projectId: "q" } }),
    ).toMatchObject({ ok: false, code: "invalid-scope" });
    expect(
      await feature.invoke(
        { ...release, pluginId: "t3/other" },
        usage,
        { q: 1 },
        { scope: project },
      ),
    ).toMatchObject({ ok: false, code: "unavailable" });
    expect(await props.openPluginView("t3/notes/advanced")).toBe(true);
    expect(await props.openPluginView("t3/other/advanced")).toBe(false);
    expect(page.opened).toEqual(["t3/notes/advanced"]);
  });
});

/** A settings section's views in the runtime and a native host, joined as the WebView joins them. */
async function openSettingsSection(
  views: ReadonlyArray<RegisteredUiView>,
  options: { readonly sectionHeight?: number; readonly contributionsOnly?: boolean } = {},
) {
  const slots: Array<SettingsSectionSlot | null> = [];
  const base = settingsSectionMount({
    environmentId: "env",
    projectId: null,
    sectionId: "plugins",
    admitted: [{ pluginId: release.pluginId, releaseId: release.releaseId }],
  });
  const mount =
    options.contributionsOnly === undefined
      ? base
      : { ...base, contributionsOnly: options.contributionsOnly };
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({}),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onSlot: (slot) => slots.push(slot),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  // The native client measured its section before the page was ready.
  host.section(options.sectionHeight ?? 80);
  client.post({ _tag: "ready" });
  const snapshot = { views };
  const registry = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
  } as unknown as ComposerUiRegistry;
  const screen = await render(
    <div id="t3-plugin-runtime">
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />
    </div>,
  );
  return { screen, slots };
}

const sectionView = (
  kind: RegisteredUiView["kind"],
  Component: RegisteredUiView["Component"],
  releaseId = release.releaseId,
): RegisteredUiView =>
  ({
    id: `${release.pluginId}/${kind}`,
    pluginId: release.pluginId,
    releaseId,
    instanceId: 1,
    kind,
    surface: "settings.section",
    selected: kind === "view.replacement",
    Component,
  }) as RegisteredUiView;

const line = (text: string) => <p style={{ height: 24, margin: 0 }}>{text}</p>;
const Note = (props: { readonly data: { readonly sectionId: string } }) =>
  line(`Note for ${props.data.sectionId}`);

describe("plugin runtime settings sections", () => {
  it("keeps room for the measured section before a contribution", async () => {
    const page = await openSettingsSection([sectionView("view.contribution", Note as never)]);
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Note for plugins")).toBeVisible();
    await expect.poll(() => page.slots.at(-1)).toEqual({ top: 0, reserved: 80, height: 104 });
    expect(settingsSectionComposition(page.slots.at(-1)!, 80)).toEqual({
      mode: "overlay",
      height: 104,
      sectionTop: 0,
    });
  });

  it("keeps views before and after the section in order around it", async () => {
    const Around = (props: { readonly Original: ComponentType }) => (
      <>
        {line("Before")}
        <props.Original />
        {line("After")}
      </>
    );
    const page = await openSettingsSection([sectionView("view.decorator", Around as never)], {
      contributionsOnly: false,
    });
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("After")).toBeVisible();
    await expect.poll(() => page.slots.at(-1)).toEqual({ top: 24, reserved: 80, height: 128 });
    // The native section lies over the slot between the two, not after both.
    expect(settingsSectionComposition(page.slots.at(-1)!, 80)).toEqual({
      mode: "overlay",
      height: 128,
      sectionTop: 24,
    });
  });

  it("reports a replacement that leaves the section out, and renders no unadmitted release", async () => {
    const Instead = () => line("Instead");
    const page = await openSettingsSection(
      [
        sectionView("view.replacement", Instead as never),
        sectionView("view.contribution", Note as never, "r0"),
      ],
      { contributionsOnly: false },
    );
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Instead")).toBeVisible();
    await expect.poll(() => page.slots.at(-1)?.top).toBeNull();
    await expect.element(page.screen.getByText("Note for plugins")).not.toBeAttached();
  });

  it("renders no decorator while mobile hosts only a section's contributions", async () => {
    const Banner = (props: { readonly Original: ComponentType }) => (
      <>
        {line("Banner")}
        <props.Original />
      </>
    );
    const page = await openSettingsSection([
      sectionView("view.decorator", Banner as never),
      sectionView("view.contribution", Note as never),
    ]);
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Note for plugins")).toBeVisible();
    await expect.element(page.screen.getByText("Banner")).not.toBeAttached();
    await expect.poll(() => page.slots.at(-1)?.top).toBe(0);
  });
});
