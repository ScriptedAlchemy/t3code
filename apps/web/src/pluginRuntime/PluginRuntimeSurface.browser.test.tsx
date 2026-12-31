import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  createPluginRuntimeHost,
  type PluginRuntimeCommandResult,
} from "@t3tools/client-runtime/pluginRuntime/host";
import {
  commandRuntimeHandlers,
  composerCommandHandlers,
  pluginCommandMount,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { UiCommandInvocation } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, RegisteredUiCommand } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";

import { render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

const composer = {
  draftKey: "env:t",
  revision: 0,
  text: "Fix",
  attachmentCount: 0,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
  interactionMode: "default",
} as const;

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
  const draft: { text: string; sent: number } = { text: composer.text, sent: 0 };
  const results: PluginRuntimeCommandResult[] = [];
  const mount = pluginCommandMount(
    { id: entry.id },
    { environmentId: "env", projectId: "p", threadId: "t" },
    composer,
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
    composer: () =>
      composerCommandHandlers({
        read: () => ({
          text: draft.text,
          revision: draft.text === composer.text ? 0 : 1,
          canEdit: true,
          canSubmit: true,
        }),
        write: (text) => (draft.text = text),
        submit: () => ((draft.sent += 1), true),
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
    expect(draft).toEqual({ text: "Fix the build", sent: 1 });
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
});
