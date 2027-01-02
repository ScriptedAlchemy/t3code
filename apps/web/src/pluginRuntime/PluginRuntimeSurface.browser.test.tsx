import { within } from "@testing-library/dom";
import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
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
  type FilePreviewActionsComposedMount,
  type FilePreviewMount,
  type PluginRuntimeInbound,
  type PullRequestCodeViewMount,
  type SettingsSectionAction,
  type SettingsSectionBody,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { extensionSettingKey } from "@t3tools/client-runtime/pluginCatalog/extensionSettings";
import {
  answerFeatureCommand,
  answerFeatureInvoke,
  featureBridgeContext,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import {
  settingsPageHandlers,
  settingsPageMount,
  settingsPageRefresh,
} from "@t3tools/client-runtime/pluginRuntime/settingsPage";
import {
  settingsSectionGates,
  settingsSectionMount,
} from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import {
  threadDetailsMount,
  threadDetailsViewData,
  type ThreadDetailsOwner,
} from "@t3tools/client-runtime/pluginRuntime/threadDetails";
import {
  applyOriginalReport,
  builtInDetailsLayout,
  type OriginalPlacement,
} from "@t3tools/client-runtime/pluginRuntime/threadDetailsRules";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import type { ExtensionSettingValue, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { type FeatureClient, useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type {
  PluginPageProps,
  PullRequestCodeViewProps,
  UiCommandInvocation,
  UiViewCompositionProps,
  UiViewProps,
} from "@t3tools/plugin-api/ui";
import type {
  ComposerUiRegistry,
  RegisteredUiCommand,
  RegisteredUiView,
} from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";

import * as Schema from "effect/Schema";
import { useLayoutEffect, useState, type ComponentType } from "react";

import { page as browserPage } from "@rstest/browser";

import { act, render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

/** A composer with none of web's mode, model, compact or turn controls: each answers false. */
const NO_CONTROLS = {
  chooseMode: () => false,
  chooseModel: () => false,
  compact: () => false,
  startTurn: async () => false,
};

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
      ...NO_CONTROLS,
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
    handlers: () => ({
      ...commandRuntimeHandlers,
      ...capabilityHandlers(mount, { composer: { target: () => native.target() } }),
    }),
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

describe("plugin runtime composed file actions", () => {
  const view = (localId: string, kind: RegisteredUiView["kind"], text: string) =>
    ({
      id: `acme/lens/${localId}`,
      pluginId: "acme/lens",
      releaseId: "1",
      instanceId: 1,
      surface: "file.preview.actions",
      kind,
      selected: true,
      Component: (props: {
        readonly Original?: ComponentType;
        readonly data: { path: string; workspaceRevision: string | null };
      }) => {
        const Original = props.Original;
        return (
          <section aria-label={text}>
            {text} {props.data.path} {props.data.workspaceRevision}
            {Original ? <Original /> : null}
          </section>
        );
      },
    }) as unknown as RegisteredUiView;
  const snapshot = {
    views: [
      view("frame", "view.decorator", "Actions frame"),
      view("callers", "view.contribution", "Callers"),
      view("other", "view.contribution", "Unlisted action"),
    ],
  };
  const registry = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;
  const mountOf = (...localIds: ReadonlyArray<string>): FilePreviewActionsComposedMount => ({
    surface: "file.preview.actions",
    view: "file.preview.actions",
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    data: { path: "src/lib.ts", text: "x", initialLine: null, workspaceRevision: "rev" },
    views: localIds.map((localId) => ({
      contributionId: `acme/lens/${localId}`,
      pluginId: "acme/lens",
      releaseId: "1",
    })),
  });

  it("draws the listed decorator and contributions as web's actions strip, and no unlisted view", async () => {
    const posted: string[] = [];
    const client = createPluginRuntimeClient((message) => {
      posted.push(message._tag);
    });
    await using screen = await render(
      <PluginRuntimeSurface
        bridge={client}
        mount={mountOf("frame", "callers")}
        registry={registry}
        locale="en"
      />,
    );
    await expect
      .element(screen.getByRole("region", { name: "Actions frame" }))
      .toContainText("Actions frame src/lib.ts rev");
    await expect
      .element(screen.getByRole("region", { name: "Callers" }))
      .toContainText("Callers src/lib.ts rev");
    await expect.element(screen.getByText("Unlisted action")).not.toBeAttached();
    expect(posted).toEqual(["mounted"]);
  });

  it("reports itself unavailable when no listed view wraps or replaces the actions", async () => {
    const posted: string[] = [];
    const client = createPluginRuntimeClient((message) => {
      posted.push(message._tag === "failed" ? `failed:${message.reason}` : message._tag);
    });
    await using _screen = await render(
      <PluginRuntimeSurface
        bridge={client}
        mount={mountOf("callers")}
        registry={registry}
        locale="en"
      />,
    );
    await expect.poll(() => posted).toEqual(["failed:unavailable"]);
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

describe("plugin runtime code view", () => {
  const VIEW = "t3/notes/review";
  const map = {
    ...release,
    localId: "map",
    version: "1",
    scope: "project",
    access: "read",
  } as const;
  const review: PullRequestCodeViewMount = {
    surface: "pull-request.code-view",
    contributionId: VIEW,
    props: {
      environmentId: "env",
      url: "https://github.com/o/r/pull/1",
      title: "Fix the cache",
      description: "Why: the cache **leaks**.",
      headOid: "a".repeat(40),
      commitOid: null,
      files: [{ path: "src/a.ts", additions: 1, deletions: 0, unresolvedThreads: 0 }],
      hasMoreFiles: true,
      reviewThreadsTruncated: false,
    },
    featureContext: null,
    canQueryProjectCode: false,
  };
  const seen: { current: PullRequestCodeViewProps | null; features: FeatureClient | null } = {
    current: null,
    features: null,
  };
  function Review(props: PullRequestCodeViewProps) {
    // What the reader chose in the view, which only a page that stays mounted keeps.
    const [picked, setPicked] = useState("none");
    const features = useFeatureClient();
    useLayoutEffect(() => {
      seen.current = props;
      seen.features = features;
    });
    return (
      <>
        <button type="button" onClick={() => setPicked(props.files.at(-1)!.path)}>
          Pick last file
        </button>
        <output aria-label="Review">{`${props.title}|${props.files.length}|${picked}`}</output>
        {props.children}
      </>
    );
  }

  const write = {
    localId: "write",
    version: "1",
    input: Schema.Struct({ head: Schema.String }),
    output: Schema.Struct({ queued: Schema.Boolean }),
    error: Schema.Never,
  };
  /** The bridge context a phone holds for the review once it is linked to thread `t`. */
  const linked = featureBridgeContext({
    owner: { environmentId: "env", projectId: "p", threadId: "t" },
    config: {
      environment: { environmentId: "env" },
      featurePlugins: [
        {
          ...release,
          available: true,
          generation: "g1",
          operations: [{ localId: "map", version: "1", scope: "project", access: "read" }],
          domains: [
            { localId: "maps", stateVersion: 1, commands: [{ localId: "write", version: "1" }] },
          ],
        },
      ],
    } as unknown as NonNullable<Parameters<typeof featureBridgeContext>[0]["config"]>,
    admitted: [{ pluginId: release.pluginId, releaseId: release.releaseId }],
    canRead: true,
    canReadFiles: false,
    canOperate: true,
  })!;

  it("takes more files and its plugin's reads as new props, and keeps what the reader picked", async () => {
    const reads: unknown[] = [];
    const commands: unknown[] = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount: review,
      theme: "light",
      locale: "en",
      handlers: () => ({
        "feature.read": async ({ operation, input }) => {
          reads.push([operation.localId, input]);
          return { ok: true, value: "the map" };
        },
        "feature.command": (params, signal) =>
          answerFeatureCommand(linked, params, signal, async (sent) => {
            commands.push([sent.domainId, sent.command.localId, sent.input, sent.scope]);
            return {
              ok: true,
              commandId: sent.commandId,
              value: { queued: true },
              revision: 1,
              replayed: false,
            };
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
        pullRequestCodeViews: [
          { id: VIEW, pluginId: release.pluginId, label: "Review", Component: Review },
        ],
      }),
    } as unknown as ComposerUiRegistry;
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={review} registry={registry} locale="en" />,
    );
    const shown = screen.getByRole("status", { name: "Review" });
    await expect.element(shown).toHaveText("Fix the cache|1|none");
    expect(seen.current!.description).toBe("Why: the cache **leaks**.");
    expect(seen.current!.featureContext).toBeUndefined();
    const thread = { environmentId: "env", projectId: "p", threadId: "t" };
    // No context yet: the view's own feature client is closed, as web's is without a thread.
    expect(seen.features!.commandAvailability(release, "maps", write, thread)).toEqual({
      available: false,
      code: "unavailable",
    });
    await screen.getByRole("button", { name: "Pick last file" }).click();
    await expect.element(shown).toHaveText("Fix the cache|1|src/a.ts");

    // The native client loads another page of files and reads which plugin reads are open.
    const { surface: _surface, contributionId: _contributionId, ...data } = review;
    await act(() =>
      host.codeView({
        ...data,
        props: {
          ...review.props,
          files: [
            ...review.props.files,
            { path: "src/b.ts", additions: 2, deletions: 2, unresolvedThreads: 1 },
          ],
          hasMoreFiles: false,
        },
        featureContext: { scope: thread, operations: [map] },
        feature: linked,
      }),
    );
    await expect.element(shown).toHaveText("Fix the cache|2|src/a.ts");
    await expect.element(screen.getByText("src/b.ts")).toBeVisible();
    const context = seen.current!.featureContext!;
    expect(context.scope).toEqual(thread);
    const own = context.operations.find(
      (entry) => entry.pluginId === release.pluginId && entry.localId === "map",
    )!;
    expect(await own.read({ q: 1 }, new AbortController().signal)).toEqual({
      ok: true,
      value: "the map",
    });
    expect(reads).toEqual([["map", { q: 1 }]]);

    // The view asks for a map to be written: its own plugin's command, in the linked thread.
    const features = seen.features!;
    expect(features.commandAvailability(release, "maps", write, thread)).toEqual({
      available: true,
    });
    expect(
      await features.command(
        release,
        "maps",
        write,
        { head: "a".repeat(40) },
        { scope: thread, commandId: "write-1" },
      ),
    ).toEqual({
      ok: true,
      commandId: "write-1",
      value: { queued: true },
      revision: 1,
      replayed: false,
    });
    expect(commands).toEqual([["maps", "write", { head: "a".repeat(40) }, thread]]);
    // The view reads and commands; no watch is offered to it.
    expect(
      features.subscriptionAvailability(
        release,
        { localId: "feed", version: "1", domainId: "maps" },
        thread,
      ),
    ).toEqual({ available: false, code: "unavailable" });
    // Another plugin's command is refused before the client is asked.
    expect(
      await features.command(
        { ...release, pluginId: "t3/other" },
        "maps",
        write,
        { head: "b" },
        { scope: thread, commandId: "write-2" },
      ),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(commands).toHaveLength(1);
  });
});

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
  options: {
    readonly sectionId?: string;
    readonly sectionHeight?: number;
    readonly contributionsOnly?: boolean;
    readonly body?: SettingsSectionBody;
    readonly app?: "mobile" | "nitro";
  } = {},
) {
  const originals: OriginalPlacement[] = [];
  const acts: SettingsSectionAction[] = [];
  let answer: unknown = { ok: true };
  const base = settingsSectionMount({
    app: options.app ?? "mobile",
    environmentId: "env",
    projectId: null,
    sectionId: options.sectionId ?? "plugins",
    admitted: [{ pluginId: release.pluginId, releaseId: release.releaseId }],
    body: options.body,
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
    handlers: () => ({
      "settingsSection.act": async ({ action }) => {
        acts.push(action);
        return (await answer) as never;
      },
    }),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onOriginal: (placement) => originals.push(placement),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  // The native client measured its section before the page was ready.
  host.originalHeight(options.sectionHeight ?? 80);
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
  return {
    screen,
    host,
    acts,
    answerActs: (next: unknown) => {
      answer = next;
    },
    originals,
    /** How the native client draws its section after the page's latest report. */
    drawn: () =>
      builtInDetailsLayout(
        "page",
        originals.length === 0
          ? null
          : applyOriginalReport(null, "page", "page", originals.at(-1)!),
      ),
  };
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
const Around = (props: { readonly Original: ComponentType }) => (
  <>
    {line("Before")}
    <props.Original />
    {line("After")}
  </>
);

describe("plugin runtime settings sections", () => {
  it("keeps the native section's place before a contribution", async () => {
    const page = await openSettingsSection([sectionView("view.contribution", Note as never)]);
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Note for plugins")).toBeVisible();
    await expect.poll(page.drawn).toEqual({ mode: "over", top: 0 });
  });

  it("keeps views before and after the native section in order around it", async () => {
    const page = await openSettingsSection([sectionView("view.decorator", Around as never)]);
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("After")).toBeVisible();
    // The section is drawn over its placeholder between the two, not after both.
    await expect.poll(page.drawn).toEqual({ mode: "over", top: 24 });
  });

  it("hides a native section a replacement leaves out, and renders no unadmitted release", async () => {
    const Instead = () => line("Instead");
    const page = await openSettingsSection([
      sectionView("view.replacement", Instead as never),
      sectionView("view.contribution", Note as never, "r0"),
    ]);
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Instead")).toBeVisible();
    await expect.poll(page.drawn).toEqual({ mode: "hidden" });
    await expect.element(page.screen.getByText("Note for plugins")).not.toBeAttached();
  });

  it("composes only sections the client draws natively, each gated on its own", async () => {
    const views = [
      sectionView("view.decorator", Around as never),
      sectionView("view.contribution", Note as never),
    ];
    const native = await openSettingsSection(views, { sectionId: "plugins" });
    await using _native = native.screen;
    await expect.element(native.screen.getByText("Before")).toBeVisible();
    // No native control for this one here: its contributions show, and nothing wraps it.
    // A section an app still shows as contributions alone, from the catalog: mobile draws them
    // all now, so this is one Nitro still gates.
    const gatedId = settingsSectionGates("nitro").find((id) => !id.endsWith("*"))!;
    const gated = await openSettingsSection(views, { sectionId: gatedId, app: "nitro" });
    await using _gated = gated.screen;
    await expect.element(gated.screen.getByText(`Note for ${gatedId}`)).toBeVisible();
    await expect.element(gated.screen.getByText("Before")).not.toBeAttached();
  });

  it("draws a section the client sends data for with web's control, which acts only through it", async () => {
    const failed = {
      pluginId: "example/flaky",
      releaseId: "one",
      title: "Flaky page",
      available: false,
      startup: { status: "failed", canRetry: true },
      hasHomepage: true,
    } as const;
    const body: SettingsSectionBody = {
      _tag: "plugins-startup",
      plugins: [failed],
      canRetry: true,
    };
    const page = await openSettingsSection([sectionView("view.decorator", Around as never)], {
      sectionId: "plugins-startup",
      body,
    });
    await using _screen = page.screen;
    // The decorator wraps web's own section, drawn on the page from the client's data.
    await expect.element(page.screen.getByText("Before")).toBeVisible();
    await expect.element(page.screen.getByText("Needs attention")).toBeVisible();
    await expect.element(page.screen.getByText("Flaky page")).toBeVisible();
    await expect.element(page.screen.getByText("After")).toBeVisible();
    await page.screen.getByRole("button", { name: "Try again: Flaky page", exact: true }).click();
    await page.screen.getByRole("button", { name: "Website" }).click();
    await expect
      .poll(() => page.acts)
      .toEqual([
        { _tag: "retryPlugin", pluginId: "example/flaky" },
        { _tag: "openPluginWebsite", pluginId: "example/flaky" },
      ]);
    // Nothing native sits over the page, so it reports no placement for one.
    expect(page.originals).toEqual([]);
    const tryAgain = page.screen.getByRole("button", {
      name: "Try again: Flaky page",
      exact: true,
    });
    const problem = page.screen.getByText("Could not start the plugin.");
    await expect.element(problem).not.toBeAttached();
    // Each retry answers only once the page shows it busy, so the check after sees its outcome.
    const retryAnswered = async (result: unknown) => {
      const answer = Promise.withResolvers<unknown>();
      page.answerActs(answer.promise);
      await tryAgain.click();
      await expect.element(tryAgain).toHaveAttribute("aria-disabled", "true");
      answer.resolve(result);
      await expect.element(tryAgain).not.toHaveAttribute("aria-disabled", "true");
    };
    // A retry the client refused shows here, and the button works again.
    await retryAnswered({ ok: false, code: "forbidden" });
    await expect.element(problem).toBeVisible();
    // The client already settled these with its user: a failure it explained, its question turned
    // down, or a question it was already asking. Each also clears the last problem.
    for (const code of ["failed", "declined", "busy"]) {
      await retryAnswered({ ok: false, code });
      await expect.element(problem).not.toBeAttached();
      // A client whose handler broke answers "unavailable".
      await retryAnswered({ ok: false, code: "unavailable" });
      await expect.element(problem).toBeVisible();
    }
    await retryAnswered({ ok: true });
    await expect.element(problem).not.toBeAttached();
    expect(page.acts).toHaveLength(10);
    // The connection lost the right to start plugins: the client's new data takes the button away.
    page.host.sectionBody({ ...body, canRetry: false });
    await expect
      .element(page.screen.getByRole("button", { name: "Try again: Flaky page", exact: true }))
      .not.toBeAttached();
    await expect.element(page.screen.getByRole("button", { name: "Website" })).toBeVisible();
  });

  it("opens an account in the client's Providers, and connects none on the page", async () => {
    const body: SettingsSectionBody = {
      _tag: "plugin-accounts",
      addsProvider: false,
      active: true,
      canChange: true,
      needsSetup: false,
      restartRequired: false,
      accounts: [{ instanceId: "used", name: "Used account" }],
      connectable: [{ instanceId: "work", name: "Work account" }],
    };
    const page = await openSettingsSection([], { sectionId: "plugin-accounts", body });
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Accounts")).toBeVisible();
    await page.screen.getByRole("button", { name: "Used account" }).click();
    await page.screen.getByRole("button", { name: "Connect an account" }).click();
    // The menu opens in a portal outside the section.
    await browserPage.getByRole("menuitem", { name: "Work account" }).click();
    await expect
      .poll(() => page.acts)
      .toEqual([
        { _tag: "openAccount", instanceId: "used" },
        { _tag: "openAccount", instanceId: "work" },
      ]);
    // Until its options are done the plugin offers no account to connect.
    page.host.sectionBody({ ...body, needsSetup: true });
    await expect
      .element(page.screen.getByRole("button", { name: "Connect an account" }))
      .not.toBeAttached();
  });

  it("tells a native client's user where to open a plugin's panels there", async () => {
    const page = await openSettingsSection([sectionView("view.contribution", Note as never)], {
      sectionId: "plugin-places",
      body: {
        _tag: "plugin-places",
        panels: [{ id: "example/board", title: "Board" }],
        inComposer: true,
      },
    });
    await using _screen = page.screen;
    await expect.element(page.screen.getByText("Where to find it")).toBeVisible();
    await expect.element(page.screen.getByText("Board")).toBeVisible();
    await expect
      .element(
        page.screen.getByText(
          "A panel in threads you have started. Open it from Workspace panels in the thread's menu.",
        ),
      )
      .toBeVisible();
    await expect.element(page.screen.getByText("Message editor")).toBeVisible();
    await expect.element(page.screen.getByText("Note for plugin-places")).toBeVisible();
    // Nothing in it acts, and the desktop's way to open panels is not offered here.
    expect(within(document.body).queryAllByRole("button")).toHaveLength(0);
    await expect.element(page.screen.getByText(/right panel/)).not.toBeAttached();
  });
});

/** A thread-details page and its native host, joined as the WebView joins them. */
async function details(
  views: ReadonlyArray<RegisteredUiView>,
  owner: ThreadDetailsOwner = { environmentId: "env", projectId: "p", threadId: "t" },
) {
  const originals: OriginalPlacement[] = [];
  const data = threadDetailsViewData({
    project: { title: "Widgets", workspaceRoot: "/repo/widgets" },
    worktreePath: null,
  });
  const mount = threadDetailsMount({
    owner,
    data,
    admitted: [{ pluginId: "example/plugin", releaseId: "1" }],
  });
  let client: ReturnType<typeof createPluginRuntimeClient>;
  let mounted!: () => void;
  const ready = new Promise<void>((resolve) => (mounted = resolve));
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({}),
    onOriginal: (placement) => originals.push(placement),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: (state) => {
      if (state.status !== "loading") mounted();
    },
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  // The native rows measure 48 points; the page keeps a placeholder that tall for them.
  host.originalHeight(48);
  client.post({ _tag: "ready" });
  const snapshot = { views };
  const registry = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;
  await using _screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  // The page posts `mounted` from its first layout pass, after the views report Original.
  await ready;
  const placeholder = document.querySelector<HTMLElement>("[data-t3-original]");
  // Each marker's text, in document order, with the placeholder as `[original]`.
  const order = [...document.querySelectorAll("[data-marker], [data-t3-original]")].map((node) =>
    node.hasAttribute("data-t3-original") ? "[original]" : (node.textContent ?? ""),
  );
  // Read before this scope unmounts the page, which reports false to a host the app would have
  // disposed by then.
  return {
    originals: [...originals],
    text: document.body.textContent ?? "",
    order,
    placeholder: placeholder && {
      height: placeholder.getBoundingClientRect().height,
      top: Math.round(placeholder.getBoundingClientRect().top),
    },
  };
}

const detailsView = (
  kind: RegisteredUiView["kind"],
  Component: RegisteredUiView["Component"],
  releaseId = "1",
): RegisteredUiView =>
  ({
    id: `example/plugin/${kind}`,
    pluginId: "example/plugin",
    releaseId,
    instanceId: 1,
    selected: true,
    kind,
    surface: "thread.details",
    Component,
  }) as RegisteredUiView;

describe("plugin runtime thread details", () => {
  it("wraps the native rows in a decorator's chrome, before and after, then the contributions", async () => {
    const { originals, order, placeholder } = await details([
      detailsView("view.decorator", (props: UiViewCompositionProps<"thread.details">) => (
        <section>
          <header data-marker style={{ height: 30 }}>
            Lens on {props.data.projectName}
          </header>
          <props.Original />
          <footer data-marker>After the details</footer>
        </section>
      )),
      detailsView("view.contribution", (props: UiViewProps<"thread.details">) => (
        <p data-marker>Extra in {props.data.workingDirectory}</p>
      )),
    ]);
    expect(order).toEqual([
      "Lens on Widgets",
      "[original]",
      "After the details",
      "Extra in /repo/widgets",
    ]);
    // The placeholder is as tall as the native rows, and the host learns where it sits.
    expect(placeholder?.height).toBe(48);
    expect(originals).toEqual([{ shown: true, top: placeholder!.top }]);
    expect(placeholder!.top).toBeGreaterThanOrEqual(30);
  });

  it("hides the native details under a replacement that leaves them out", async () => {
    const { originals, text, placeholder } = await details([
      detailsView("view.replacement", (props: UiViewCompositionProps<"thread.details">) => (
        <span>Only {props.data.workingDirectory}</span>
      )),
    ]);
    expect(text).toContain("Only /repo/widgets");
    expect(placeholder).toBeNull();
    expect(originals).toEqual([{ shown: false }]);
  });

  it("gives a draft's views its project scope and no thread", async () => {
    const { text } = await details(
      [
        detailsView("view.contribution", (props: UiViewProps<"thread.details">) => (
          <span>
            Scope {props.scope.projectId}/{props.scope.threadId ?? "no thread"}
          </span>
        )),
      ],
      { environmentId: "env", projectId: "p", threadId: null },
    );
    expect(text).toContain("Scope p/no thread");
  });

  it("renders no view from a release the host did not admit", async () => {
    const { originals, text } = await details([
      detailsView(
        "view.contribution",
        (props: UiViewProps<"thread.details">) => <span>Extra {props.data.projectName}</span>,
        "2",
      ),
    ]);
    expect(text).not.toContain("Extra");
    // No admitted view, so the built-in view stands alone and stays placed.
    expect(originals.map(({ shown }) => shown)).toEqual([true]);
  });
});
