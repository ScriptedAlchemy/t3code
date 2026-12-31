import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { sheetMayOpen, sheetMayPresent } from "./commandRules.ts";
import { composerPartsToShow, pluginRuntimeContributions } from "./contributions.ts";
import {
  commandRuntimeHandlers,
  nativeCommandComposer,
  type NativeComposerView,
} from "./commands.ts";
import { capabilityHandlers } from "./capabilities.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  type ComposerSurfaceMount,
  type PluginRuntimeInbound,
  pluginRuntimeDelivery,
} from "./protocol.ts";

/** A composer with none of web's mode, model, compact or turn controls: each answers false. */
const NO_CONTROLS = {
  chooseMode: () => false,
  chooseModel: () => false,
  compact: () => false,
  startTurn: async () => false,
};

/** A composer part over a native draft whose actions only record; nothing is sent. */
function connect() {
  const view: { -readonly [K in keyof NativeComposerView]: NativeComposerView[K] } = {
    text: "fix it",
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
  };
  const native = nativeCommandComposer({
    draftKey: () => "env:t",
    read: () => view,
    actions: () => ({
      ...NO_CONTROLS,
      write: (text) => void (view.text = text),
      submit: () => false,
    }),
  });
  const mount: ComposerSurfaceMount = {
    surface: "composer.surface",
    part: "editor",
    scope: { environmentId: "env", projectId: "p", threadId: "t" },
    ...native.snapshot(),
    composer: native.snapshot().composer!,
    editor: null,
    admitted: [{ pluginId: "example/plugin", releaseId: "1" }],
  };
  const heard: unknown[] = [];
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
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.onComposerUpdate((update) => heard.push(update.composer.text));
  client.post({ _tag: "ready" });
  const push = () => host.updateComposer({ ...native.snapshot(), editor: null });
  return { client, view, heard, push };
}

describe("plugin runtime composer parts", () => {
  it("edits the live draft for as long as it shows, and hears each change of it", async () => {
    const { client, view, heard, push } = connect();
    for (const text of ["a", "ab", "abc"])
      expect(await client.request("composer.replaceText", { text })).toEqual({ ok: true });
    expect(view.text).toBe("abc");
    push();
    expect(heard).toEqual(["abc"]);
  });

  it("refuses edits once the native draft locks, by the draft the page last heard", async () => {
    const { client, view, push } = connect();
    view.canEdit = false;
    push();
    expect(await client.request("composer.replaceText", { text: "late" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    view.canEdit = true;
    push();
    expect(await client.request("composer.replaceText", { text: "again" })).toEqual({ ok: true });
    expect(view.text).toBe("again");
  });

  it("moves the native caret only within the draft the host has now", async () => {
    const { client, view, push } = connect();
    const carets: unknown[] = [];
    view.text = "fix it";
    push();
    // The connect() fixture's native composer has no select action; this one records it.
    const target = nativeCommandComposer({
      draftKey: () => "env:t",
      read: () => view,
      actions: () => ({
        ...NO_CONTROLS,
        write: () => {},
        submit: () => false,
        select: (range: { readonly start: number; readonly end: number }) => (
          carets.push(range),
          true
        ),
      }),
    }).handlers();
    expect(target["composer.select"]({ start: 3, end: 3 })).toBe(true);
    expect(target["composer.select"]({ start: 4, end: 99 })).toBe(false);
    expect(target["composer.select"]({ start: 5, end: 2 })).toBe(false);
    expect(carets).toEqual([{ start: 3, end: 3 }]);
    // Without a select action, as for a command, the caret is refused.
    expect(await client.request("composer.select", { start: 1, end: 1 })).toEqual({
      ok: false,
      code: "refused",
    });
  });

  it("removes an attachment and stops a run only through the native composer's own controls", async () => {
    const { client, view, push } = connect();
    const removed: string[] = [];
    let stops = 0;
    const handlers = (actions: Partial<{ removeAttachment: boolean; interrupt: boolean }>) =>
      nativeCommandComposer({
        draftKey: () => "env:t",
        read: () => view,
        actions: () => ({
          ...NO_CONTROLS,
          write: () => {},
          submit: () => false,
          ...(actions.removeAttachment
            ? { removeAttachment: (id: string) => (removed.push(id), true) }
            : {}),
          ...(actions.interrupt ? { interrupt: () => (stops++, true) } : {}),
        }),
      }).handlers();
    const native = handlers({ removeAttachment: true, interrupt: true });
    expect(native["composer.removeAttachment"]({ attachmentId: "img" })).toBe(true);
    expect(native["composer.interrupt"]({})).toBe(true);
    // A locked draft keeps its attachments; Stop is still the user's.
    view.canEdit = false;
    expect(native["composer.removeAttachment"]({ attachmentId: "file" })).toBe(false);
    expect(native["composer.interrupt"]({})).toBe(true);
    expect(removed).toEqual(["img"]);
    expect(stops).toBe(2);
    // The page opens the native model picker only while the draft is the user's to change.
    let pickers = 0;
    const picker = nativeCommandComposer({
      draftKey: () => "env:t",
      read: () => view,
      actions: () => ({
        ...NO_CONTROLS,
        write: () => {},
        submit: () => false,
        openModelPicker: () => (pickers++, true),
      }),
    }).handlers();
    expect(picker["composer.openModelPicker"]({})).toBe(false);
    view.canEdit = true;
    expect(picker["composer.openModelPicker"]({})).toBe(true);
    expect(pickers).toBe(1);
    // A codec action runs through the native composer's own pick, only on an editable draft.
    const picked: string[] = [];
    const codecs = nativeCommandComposer({
      draftKey: () => "env:t",
      read: () => view,
      actions: () => ({
        ...NO_CONTROLS,
        write: () => {},
        submit: () => false,
        runContextAction: (codecId: string) =>
          codecId === "example/issue" && !!picked.push(codecId),
      }),
    }).handlers();
    expect(codecs["composer.runContextAction"]({ codecId: "example/issue" })).toBe(true);
    // One the native composer does not offer now is refused there.
    expect(codecs["composer.runContextAction"]({ codecId: "example/gone" })).toBe(false);
    view.canEdit = false;
    expect(codecs["composer.runContextAction"]({ codecId: "example/issue" })).toBe(false);
    expect(picked).toEqual(["example/issue"]);
    view.canEdit = true;
    view.canEdit = false;
    // A host without those controls refuses them.
    const bare = handlers({});
    expect(bare["composer.openModelPicker"]({})).toBe(false);
    expect(bare["composer.removeAttachment"]({ attachmentId: "img" })).toBe(false);
    expect(bare["composer.interrupt"]({})).toBe(false);
    // The page asks by the draft it last heard: locked, so removal is forbidden before the host.
    push();
    expect(await client.request("composer.removeAttachment", { attachmentId: "img" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(await client.request("composer.interrupt", {})).toEqual({ ok: false, code: "refused" });
    expect(await client.request("composer.openModelPicker", {})).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(await client.request("composer.runContextAction", { codecId: "example/issue" })).toEqual(
      { ok: false, code: "forbidden" },
    );
  });

  it("shows a part only for admitted releases and only among the kinds the host passes", () => {
    const release = {
      format: 1,
      pluginId: "example/plugin",
      releaseId: "1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      effectVersion: "4.0.0",
      artifacts: {
        web: {
          entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
          expose: "./ui",
        },
      },
    } as const;
    const contributions = pluginRuntimeContributions({
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            ...release,
            contributions: [
              { localId: "bar", kind: "toolbar", order: 0 },
              { localId: "editor", kind: "composer.editor", order: 1 },
            ],
          },
        },
      ],
    });
    const admitted = [{ pluginId: "example/plugin", releaseId: "1" }];
    expect(composerPartsToShow(contributions, admitted, ["toolbar"])).toEqual({
      toolbar: true,
      editor: false,
      composer: false,
    });
    // The editor's wiring, exercised while the runtime still leaves it unclaimed.
    expect(composerPartsToShow(contributions, admitted, ["toolbar", "composer.editor"])).toEqual({
      toolbar: true,
      editor: true,
      composer: false,
    });
    expect(composerPartsToShow(contributions, [], ["toolbar", "composer.editor"])).toEqual({
      toolbar: false,
      editor: false,
      composer: false,
    });
    // Decorators, a replacement or a layout draw the whole composer on the page.
    const wrapped = pluginRuntimeContributions({
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            ...release,
            contributions: [
              { localId: "frame", kind: "decorator", order: 0 },
              {
                localId: "grid",
                kind: "composer.layout",
                order: 1,
                // A layout places every part of the composer, each once.
                slots: [
                  "editor",
                  "attachments",
                  "context-items",
                  "toolbar",
                  "model-controls",
                  "submit-controls",
                  "footer",
                ],
              },
            ],
          },
        },
      ],
    });
    expect(wrapped.map((entry) => entry.composerPart)).toEqual(["decorator", "layout"]);
    expect(composerPartsToShow(wrapped, admitted, ["toolbar"])).toEqual({
      toolbar: false,
      editor: false,
      composer: false,
    });
    expect(composerPartsToShow(wrapped, admitted, ["decorator"])).toEqual({
      toolbar: false,
      editor: false,
      composer: true,
    });
    expect(composerPartsToShow(wrapped, admitted, ["composer.layout"]).composer).toBe(true);
  });

  it("opens a native sheet once, and presents it for a composer a plugin page draws", () => {
    // A second ask while the sheet opens or shows is refused, so it never stacks on itself.
    expect(sheetMayOpen(false)).toBe(true);
    expect(sheetMayOpen(true)).toBe(false);
    // A page-drawn composer never had a native editor; its sheet still presents.
    expect(sheetMayPresent({ stillOpening: true, hadEditor: false, hasEditor: false })).toBe(true);
    expect(sheetMayPresent({ stillOpening: true, hadEditor: true, hasEditor: true })).toBe(true);
    // A native composer that lost its editor during the frame closed; so did one that unmounted.
    expect(sheetMayPresent({ stillOpening: true, hadEditor: true, hasEditor: false })).toBe(false);
    expect(sheetMayPresent({ stillOpening: false, hadEditor: false, hasEditor: false })).toBe(
      false,
    );
  });
});
