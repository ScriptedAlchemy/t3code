import { describe, expect, it } from "vite-plus/test";

import type { ComposerIntent, UiPlugin } from "./ui.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease } from "./uiRelease.ts";

const intent: ComposerIntent = {
  snapshot: {
    environmentId: "environment-a",
    projectId: "project-a",
    threadId: "thread-a",
    draftKey: "draft-a",
    revision: 3,
    text: "Original",
    attachmentCount: 1,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: true,
  },
  submissionTarget: "provider-turn",
  dispatchMode: "auto",
};
const release = (
  id: string,
  fields: readonly ("text" | "dispatchMode")[],
  order = 0,
): UiPluginRelease => ({
  format: 1,
  pluginId: `example/${id}`,
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    {
      localId: "prepare",
      kind: "composer.intent.prepare",
      fields: [...fields] as ["text" | "dispatchMode", ...("text" | "dispatchMode")[]],
      required: true,
      order,
    },
  ],
  artifacts: { web: { entry: "/intent/mf-manifest.json", expose: "./ui" } },
});
function module(
  release: UiPluginRelease,
  prepare: Extract<
    UiPlugin["contributions"][number],
    { kind: "composer.intent.prepare" }
  >["prepare"],
) {
  return {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: "prepare", kind: "composer.intent.prepare", prepare }],
    } satisfies UiPlugin,
  };
}

describe("composer intent preparation", () => {
  it("orders independent field owners deterministically and retains the source draft", () => {
    const text = release("text", ["text"], 1);
    const mode = release("mode", ["dispatchMode"], 2);
    for (const selected of [
      [text, mode],
      [mode, text],
    ]) {
      const registry = createComposerUiRegistry({
        format: 1,
        plugins: selected.map((release) => ({ enabled: true, release })),
      });
      const calls: string[] = [];
      registry.register(
        text,
        module(text, ({ snapshot }) => {
          calls.push("text");
          expect(Object.isFrozen(snapshot)).toBe(true);
          return { text: `Prepared: ${snapshot.text}` };
        }),
      );
      const remove = registry.register(
        mode,
        module(mode, ({ snapshot }) => {
          calls.push(snapshot.text);
          return { dispatchMode: "queue" };
        }),
      );
      const prepared = registry.prepare(intent);
      expect(prepared).toMatchObject({
        decision: "allow",
        intent: { snapshot: { text: "Prepared: Original", revision: 3 }, dispatchMode: "queue" },
      });
      expect(calls).toEqual(["text", "Prepared: Original"]);
      expect(intent.snapshot.text).toBe("Original");
      if (prepared.decision !== "allow") throw new Error("Preparation failed");
      expect(prepared.isCurrent()).toBe(true);
      remove();
      expect(prepared.isCurrent()).toBe(false);
      expect(registry.prepare(intent)).toMatchObject({
        decision: "reject",
        contributionId: "example/mode/prepare",
      });
      registry.dispose();
    }
  });

  it.each([
    ["undeclared field", () => ({ dispatchMode: "queue" })],
    ["reserved identity", () => ({ text: "changed", environmentId: "other" })],
    ["asynchronous result", () => Promise.resolve({ text: "late" })],
    ["invalid text", () => ({ text: 123 })],
    [
      "exception",
      () => {
        throw new Error("bad preparation");
      },
    ],
  ])("rejects %s without changing the draft", (_case, prepare) => {
    const selected = release("text", ["text"]);
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: selected }],
    });
    registry.register(selected, module(selected, prepare as never));
    expect(registry.prepare(intent)).toMatchObject({
      decision: "reject",
      contributionId: "example/text/prepare",
    });
    expect(intent.snapshot.text).toBe("Original");
    registry.dispose();
  });

  it("rejects overlapping ownership before either module activates", () => {
    const first = release("first", ["text"]);
    const second = release("second", ["text"]);
    expect(() =>
      createComposerUiRegistry({
        format: 1,
        plugins: [first, second].map((release) => ({ enabled: true, release })),
      }),
    ).toThrow("both own 'text'");
  });

  it("keeps pending-question answers outside provider intent transformation", () => {
    const selected = release("text", ["text"]);
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: selected }],
    });
    const prepared = registry.prepare({ ...intent, submissionTarget: "pending-user-input" });
    expect(prepared).toMatchObject({
      decision: "allow",
      intent: { snapshot: { text: "Original" } },
    });
    registry.dispose();
  });

  it("preserves the ordinary host path when no intent transform is selected", () => {
    const registry = createComposerUiRegistry({ format: 1, plugins: [] });
    expect(registry.prepare(intent)).toMatchObject({
      decision: "allow",
      intent,
      hasTransforms: false,
    });
    registry.dispose();
    expect(registry.prepare(intent)).toMatchObject({ decision: "reject" });
  });
});
