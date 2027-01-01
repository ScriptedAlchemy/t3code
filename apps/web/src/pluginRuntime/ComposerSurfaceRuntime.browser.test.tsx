import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  commandRuntimeHandlers,
  nativeCommandComposer,
} from "@t3tools/client-runtime/pluginRuntime/commands";
import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import { hostDraftAttachments } from "@t3tools/client-runtime/pluginRuntime/hostThumbnails";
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

/** A composer with none of web's mode, model, compact or turn controls: each answers false. */
const NO_CONTROLS = {
  chooseMode: () => false,
  chooseModel: () => false,
  compact: () => false,
  startTurn: async () => false,
};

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
  editor: ComponentType<ComposerSurfaceProps> | null = ShoutEditor,
  composer: {
    readonly decorator?: ComponentType<ComposerSurfaceProps>;
    readonly layout?: ComponentType<ComposerSurfaceProps>;
    readonly admitted?: ComposerSurfaceMount["admitted"];
  } = {},
) {
  const draft = {
    text: "fix it",
    caret: 6,
    attachments: [
      { id: "img-1", name: "shot.png", type: "image" as const },
      { id: "file-1", name: "notes.md", type: "file" as const },
    ],
    running: true,
    stops: 0,
    pickers: 0,
    contextRuns: [] as string[],
  };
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
      modelSelection: { instanceId: "codex", model: "gpt-test" },
      availableModels: [{ instanceId: "codex", model: "gpt-test", label: "GPT Test" }],
      canChoose: true,
      hasThread: true,
      compaction: null,
      canStartTurn: true,
      canStartNewThread: false,
      proposedPlan: null,
    }),
    actions: () => ({
      ...NO_CONTROLS,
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
      removeAttachment: (id) => {
        draft.attachments = draft.attachments.filter((attachment) => attachment.id !== id);
        sync();
        return true;
      },
      interrupt: () => {
        draft.stops += 1;
        return true;
      },
      openModelPicker: () => {
        draft.pickers += 1;
        return true;
      },
      runContextAction: (codecId) => {
        draft.contextRuns.push(codecId);
        return true;
      },
    }),
  });
  // What a native composer lends the page's editor: its caret, chip records and skills.
  const editorState = () =>
    part === "toolbar"
      ? null
      : {
          selection: { start: draft.caret, end: draft.caret },
          records: [],
          skills: [],
          attachments: hostDraftAttachments(
            draft.attachments.map(({ id, name, type }) => ({
              type,
              id,
              name,
              mimeType: type === "image" ? "image/png" : "text/markdown",
              sizeBytes: 12,
              thumbnail: type === "image" ? PIXEL : "file:///private/var/notes.md",
            })),
          ),
          canInterrupt: draft.running,
          contextActions: [{ codecId: "example/issues/issue", label: "Find issue" }],
        };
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
    admitted: composer.admitted ?? [{ pluginId: "example/plugin", releaseId: "1" }],
  };
  let failed: unknown = null;
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => ({
      ...commandRuntimeHandlers,
      ...capabilityHandlers(mount, { composer: { target: () => native.target() } }),
    }),
    send: (message: PluginRuntimeInbound) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => {
    if (message._tag === "failed") failed = message.reason;
    host.receive(JSON.stringify(message));
  });
  client.post({ _tag: "ready" });
  const snapshot = {
    toolbar: [entry("example/plugin", TidyButton), entry("example/other", TidyButton)],
    decorators: composer.decorator ? [entry("example/plugin", composer.decorator)] : [],
    replacement: null,
    editor: editor === null ? null : entry("example/plugin", editor),
    layout: composer.layout ? entry("example/plugin", composer.layout) : null,
  };
  const registry = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    reportRenderFailure: () => {},
  } as unknown as ComposerUiRegistry;
  const screen = await render(
    <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
  );
  return { screen, draft, nextWrite, sync, failed: () => failed };
}

// A 1x1 PNG, as a native host's bounded thumbnail of a draft image.
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** A layout that puts the native composer's send controls above its editor. */
function SendFirstLayout(props: ComposerSurfaceProps) {
  return (
    <section aria-label="Send first">
      <props.parts.SubmitControls />
      <props.parts.ContextItems />
      <props.parts.ModelControls />
      <props.parts.Toolbar />
      <props.parts.Attachments />
      <props.parts.Editor />
      <props.parts.Footer />
    </section>
  );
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

  it("draws a layout over the native composer's own parts, acting through the native host", async () => {
    const { screen, draft, sync } = await show("composer", null, {
      layout: SendFirstLayout,
      decorator: (props) => (
        <div aria-label="Decorated">
          <props.Original />
        </div>
      ),
    });
    await using _screen = screen;
    const layout = screen.getByRole("region", { name: "Send first" });
    await expect.element(layout).toBeVisible();
    // The decorator wraps the whole composer, layout included.
    expect(screen.container.querySelector('[aria-label="Decorated"] section')).not.toBeNull();
    // web's own editor edits the native draft from inside the layout.
    const editor = screen.getByRole("textbox", { name: "Message" });
    await expect.element(editor).toHaveText("fix it");
    await editor.fill("ship it");
    await expect.element(editor).toHaveText("ship it");
    expect(draft.text).toBe("ship it");
    // The image draws from the host's thumbnail; a path offered as one never reaches the page.
    await expect.element(screen.getByRole("img", { name: "shot.png" })).toBeVisible();
    expect(screen.container.innerHTML).not.toContain("file://");
    // The draft's model shows by name; choosing one opens the native client's own picker.
    await screen.getByRole("button", { name: "GPT Test" }).click();
    expect(draft.pickers).toBe(1);
    // A context codec's action shows as web shows it, and runs the native client's own pick.
    await screen.getByRole("button", { name: "Find issue" }).click();
    expect(draft.contextRuns).toEqual(["example/issues/issue"]);
    // Removing goes through the native composer, which then sends the draft back.
    await screen.getByRole("button", { name: "Remove notes.md" }).click();
    expect(draft.attachments.map(({ id }) => id)).toEqual(["img-1"]);
    await expect
      .element(screen.getByRole("button", { name: "Remove notes.md" }))
      .not.toBeAttached();
    // With nothing left to send, Stop shows, and it is the native composer's own.
    draft.text = "";
    draft.attachments = [];
    sync();
    await screen.getByRole("button", { name: "Stop generation" }).click();
    expect(draft.stops).toBe(1);
    draft.running = false;
    sync();
    await expect
      .element(screen.getByRole("button", { name: "Stop generation" }))
      .not.toBeAttached();
  });

  it("leaves the native composer in place when nothing wrapping it is admitted", async () => {
    const { screen, failed } = await show("composer", null, {
      layout: SendFirstLayout,
      admitted: [{ pluginId: "example/other", releaseId: "1" }],
    });
    await using _screen = screen;
    expect(screen.container.querySelector("section")).toBeNull();
    expect(failed()).toBe("unavailable");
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
      hostDraftAttachments([
        {
          type: "image",
          id: "att-2",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
          thumbnail: PIXEL,
        },
      ]),
    );
    expect([...drawn.keys()]).toEqual(["terminal_one", "file_one", "image_one"]);
    expect(drawn.get("terminal_one")).toMatchObject({
      kind: "terminal",
      record: { terminalLabel: "Terminal 1", lineStart: 1, lineEnd: 2, text: "ls" },
    });
    // A file the server holds draws as attached, never asking to be attached again.
    expect(drawn.get("file_one")).toMatchObject({
      kind: "file",
      record: { name: "notes.md", file: null, uploadedAttachmentId: "att-1" },
    });
    // An image chip draws the thumbnail the native client made of it.
    expect(drawn.get("image_one")).toMatchObject({
      kind: "image",
      record: { name: "shot.png", previewUrl: PIXEL, file: null, uploadedAttachmentId: "att-2" },
    });
    // Without a thumbnail it draws as web draws an image it holds no bytes for.
    expect(
      hostDraftRecords(
        [
          {
            version: 1,
            label: "Chip",
            kind: "image",
            contextId: "image_one",
            attachmentId: "att-2",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 12,
          },
        ] as never,
        null,
      ).get("image_one"),
    ).toMatchObject({ kind: "image", record: { previewUrl: "" } });
  });
});
