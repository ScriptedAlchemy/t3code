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
import type { UiCommandInvocation } from "@t3tools/plugin-api/ui";
import type {
  ComposerUiRegistry,
  RegisteredUiCommand,
  RegisteredUiView,
} from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";
import type { ComponentType } from "react";

import { render } from "../../test/render";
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
  const view = (localId: string, kind: RegisteredUiView["kind"], text: string) =>
    ({
      id: `acme/lens/${localId}`,
      pluginId: "acme/lens",
      releaseId: "1",
      instanceId: 1,
      surface: "file.preview",
      kind,
      selected: true,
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
    };
    await using _screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    await expect.poll(() => posted).toEqual(["failed:unavailable"]);
  });
});
