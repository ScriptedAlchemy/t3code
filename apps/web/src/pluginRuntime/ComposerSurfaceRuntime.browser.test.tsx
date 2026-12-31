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
import { hostDraftRecords } from "./HostComposerEditor";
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
async function show(
  part: ComposerSurfaceMount["part"],
  editor: ComponentType<ComposerSurfaceProps> = ShoutEditor,
) {
  const draft = { text: "fix it", caret: 6 };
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
        sync();
      },
      submit: () => false,
      select: ({ end }) => {
        draft.caret = end;
        return true;
      },
    }),
  });
  // What a native composer lends the page's editor: its caret, chip records and skills.
  const editorState = () =>
    part === "editor"
      ? { selection: { start: draft.caret, end: draft.caret }, records: [], skills: [] }
      : null;
  // The native composer sends each change of its draft back to the page.
  const sync = () =>
    host.updateComposer({
      composer: native.snapshot().composer!,
      thread: null,
      editor: editorState(),
    });
  const mount: ComposerSurfaceMount = {
    surface: "composer.surface",
    part,
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    composer: native.snapshot().composer!,
    thread: null,
    editor: editorState(),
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
    editor: entry("example/plugin", editor),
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
  return { screen, draft, nextWrite, sync };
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

  it("draws web's own editor under a plugin editor that wraps it, over the native draft", async () => {
    const { screen, draft, sync } = await show("editor", (props) => (
      <section aria-label="Plugin frame">
        <props.Original />
      </section>
    ));
    await using _screen = screen;
    const editor = screen.getByRole("textbox", { name: "Message" });
    await expect.element(editor).toHaveText("fix it");
    await editor.fill("ship it");
    await expect.element(editor).toHaveText("ship it");
    expect(draft.text).toBe("ship it");
    // The caret reaches the native composer, where its slash and mention menus read it.
    expect(draft.caret).toBe("ship it".length);
    // A native change, such as a menu pick or dictation, replaces what the page shows.
    draft.text = "ship it now";
    draft.caret = draft.text.length;
    sync();
    await expect.element(editor).toHaveText("ship it now");
  });

  it("draws native records as web's chips, through web's own conversions", () => {
    const base = { version: 1, label: "Chip" } as const;
    const drawn = hostDraftRecords(
      [
        {
          ...base,
          kind: "terminal",
          contextId: "terminal_one",
          terminalId: "t1",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 2,
          text: "ls",
        },
        {
          ...base,
          kind: "file",
          contextId: "file_one",
          attachmentId: "att-1",
          name: "notes.md",
          mimeType: "text/markdown",
          sizeBytes: 12,
        },
        {
          ...base,
          kind: "image",
          contextId: "image_one",
          attachmentId: "att-2",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
        },
      ] as never,
      "t" as never,
    );
    expect([...drawn.keys()]).toEqual(["terminal_one", "file_one"]);
    expect(drawn.get("terminal_one")).toMatchObject({
      kind: "terminal",
      record: { terminalLabel: "Terminal 1", lineStart: 1, lineEnd: 2, text: "ls" },
    });
    // A file the server holds draws as attached, never asking to be attached again.
    expect(drawn.get("file_one")).toMatchObject({
      kind: "file",
      record: { name: "notes.md", file: null, uploadedAttachmentId: "att-1" },
    });
  });
});
