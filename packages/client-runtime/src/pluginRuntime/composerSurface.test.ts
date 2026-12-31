import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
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
  const push = () =>
    host.updateComposer(native.snapshot() as Pick<ComposerSurfaceMount, "composer" | "thread">);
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
});
