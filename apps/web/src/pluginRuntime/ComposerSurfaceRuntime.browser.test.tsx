import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  commandRuntimeHandlers,
  nativeCommandComposer,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type ComposerSurfaceMount,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { useComposerController, type ComposerSurfaceProps } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";
import type { ComponentType } from "react";

import { render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

const entry = (pluginId: string, Component: ComponentType<ComposerSurfaceProps>) => ({
  id: `${pluginId}/part`,
  pluginId,
  releaseId: "1",
  instanceId: 1,
  Component,
});

function TidyButton(props: ComposerSurfaceProps) {
  const { actions } = useComposerController();
  return (
    <props.parts.ActionButton onClick={() => void actions.appendText(" [tidy]")}>
      Tidy
    </props.parts.ActionButton>
  );
}

function ShoutEditor() {
  const { snapshot, actions } = useComposerController();
  return (
    <input
      aria-label="Shout editor"
      value={snapshot.text}
      onChange={(event) => void actions.replaceText(event.target.value.toUpperCase())}
    />
  );
}

/** The page drawing one composer part over a native draft, joined to a real host. */
async function show(part: ComposerSurfaceMount["part"]) {
  const draft = { text: "fix it" };
  // Resolves with the native draft's next text, written by the page through the host.
  let wrote: (text: string) => void = () => {};
  const nextWrite = () => new Promise<string>((resolve) => (wrote = resolve));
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
      planModeAvailable: false,
      modelSelection: null,
      availableModels: [],
      canChoose: true,
      hasThread: true,
      compaction: null,
      canStartTurn: true,
      canStartNewThread: false,
      proposedPlan: null,
    }),
    actions: () => ({
      write: (text) => {
        draft.text = text;
        wrote(text);
        // The native composer sends each change of its draft back to the page.
        host.updateComposer({ composer: native.snapshot().composer!, thread: null });
      },
      submit: () => false,
    }),
  });
  const mount: ComposerSurfaceMount = {
    surface: "composer.surface",
    part,
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    composer: native.snapshot().composer!,
    thread: null,
    admitted: [{ pluginId: "example/plugin", releaseId: "1" }],
  };
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => commandRuntimeHandlers,
    composer: () => native.handlers(),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.post({ _tag: "ready" });
  const snapshot = {
    toolbar: [entry("example/plugin", TidyButton), entry("example/other", TidyButton)],
    decorators: [],
    replacement: null,
    editor: entry("example/plugin", ShoutEditor),
    layout: null,
  };
  const registry = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;
  const screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  return { screen, draft, nextWrite };
}

describe("plugin runtime composer parts", () => {
  it("draws only the admitted toolbar, whose actions edit the native draft", async () => {
    const { screen, nextWrite } = await show("toolbar");
    await using _screen = screen;
    const buttons = screen.getByRole("button", { name: "Tidy" });
    await expect.element(buttons).toBeVisible();
    // The other plugin's toolbar is not admitted here, so only one button shows.
    expect(screen.container.querySelectorAll("button")).toHaveLength(1);
    const written = nextWrite();
    await buttons.click();
    expect(await written).toBe("fix it [tidy]");
  });

  it("makes the admitted editor the active editor over the native draft", async () => {
    const { screen, draft } = await show("editor");
    await using _screen = screen;
    const editor = screen.getByRole("textbox", { name: "Shout editor" });
    await expect.element(editor).toHaveValue("fix it");
    await editor.fill("ship it");
    // The page shows what the native draft now holds, as the host sent it back.
    await expect.element(editor).toHaveValue("SHIP IT");
    expect(draft.text).toBe("SHIP IT");
  });
});
