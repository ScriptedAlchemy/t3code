import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { composerPartsToShow, pluginRuntimeContributions } from "./contributions.ts";
import {
  commandRuntimeHandlers,
  nativeCommandComposer,
  type NativeComposerView,
} from "./commands.ts";
import { createPluginRuntimeHost } from "./host.ts";
import {
  type ComposerSurfaceMount,
  type PluginRuntimeInbound,
  pluginRuntimeDelivery,
} from "./protocol.ts";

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
    actions: () => ({ write: (text) => void (view.text = text), submit: () => false }),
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
    handlers: () => commandRuntimeHandlers,
    composer: () => native.handlers(),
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

  it("shows a part only for admitted releases and only among the kinds the host passes", () => {
    const contributions = pluginRuntimeContributions({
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
              { localId: "bar", kind: "toolbar", order: 0 },
              { localId: "editor", kind: "composer.editor", order: 1 },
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
    const admitted = [{ pluginId: "example/plugin", releaseId: "1" }];
    expect(composerPartsToShow(contributions, admitted, ["toolbar"])).toEqual({
      toolbar: true,
      editor: false,
    });
    // The editor's wiring, exercised while the runtime still leaves it unclaimed.
    expect(composerPartsToShow(contributions, admitted, ["toolbar", "composer.editor"])).toEqual({
      toolbar: true,
      editor: true,
    });
    expect(composerPartsToShow(contributions, [], ["toolbar", "composer.editor"])).toEqual({
      toolbar: false,
      editor: false,
    });
  });
});
