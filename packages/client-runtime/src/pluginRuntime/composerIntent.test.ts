import { describe, expect, it } from "@rstest/core";
import type { ComposerIntent, ComposerValidationResult } from "@t3tools/plugin-api/ui";
import type { ComposerReleaseOwner } from "@t3tools/plugin-api/ui-registry";

import { answerComposerIntent, startIntentWait } from "./composerIntent.ts";
import { decideSend, sendNeedsIntentGate } from "./intentRules.ts";
import type { ComposerIntentMount } from "./protocol.ts";

const own = { pluginId: "example/plugin", releaseId: "1" };
const other = { pluginId: "example/other", releaseId: "1" };

const mount: ComposerIntentMount = {
  surface: "composer.intent",
  scope: { environmentId: "env", projectId: "p", threadId: "t" },
  composer: {
    draftKey: "env:t",
    revision: 2,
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
  dispatchMode: "queue",
  prepare: true,
  admitted: [own],
};

/** A registry whose hooks are plain functions; `admit` is recorded per call. */
function registry(hooks: {
  readonly prepare?: (intent: ComposerIntent) => ComposerIntent | { message: string };
  readonly validate?: (intent: ComposerIntent) => ComposerValidationResult;
}) {
  const asked: Array<readonly [string, boolean, boolean]> = [];
  const admits = (admit: ((owner: ComposerReleaseOwner) => boolean) | undefined) =>
    [admit?.(own) ?? true, admit?.(other) ?? true] as const;
  return {
    asked,
    prepare: (intent: ComposerIntent, admit?: (owner: ComposerReleaseOwner) => boolean) => {
      asked.push(["prepare", ...admits(admit)]);
      const result = hooks.prepare?.(intent) ?? intent;
      return "message" in result
        ? ({ decision: "reject", message: result.message } as const)
        : ({ decision: "allow", intent: result, isCurrent: () => true } as const);
    },
    validate: (intent: ComposerIntent, admit?: (owner: ComposerReleaseOwner) => boolean) => {
      asked.push(["validate", ...admits(admit)]);
      return hooks.validate?.(intent) ?? { decision: "allow" };
    },
  };
}

describe("composer intent gate", () => {
  it("gates provider turns only where an admitted release declares a hook, or while unknown", () => {
    const gate = (
      selection: "loading" | "disconnected" | "read",
      declared: ReadonlyArray<typeof own>,
      submissionTarget: "provider-turn" | "pending-user-input" = "provider-turn",
    ) => sendNeedsIntentGate({ selection, declared, admitted: [own], submissionTarget });
    expect(gate("read", [])).toBe(false);
    expect(gate("read", [other])).toBe(false);
    expect(gate("read", [own])).toBe(true);
    expect(gate("loading", [])).toBe(true);
    expect(gate("disconnected", [own])).toBe(true);
    expect(gate("read", [own], "pending-user-input")).toBe(false);
  });

  it("fails closed: a failed or silent page rejects the send", () => {
    const original = { text: "Fix it", dispatchMode: undefined };
    expect(decideSend(original, "failed")).toEqual({ decision: "reject", message: null });
    expect(decideSend(original, "timeout")).toEqual({ decision: "reject", message: null });
    expect(decideSend(original, { decision: "reject", message: "Add a ticket" })).toEqual({
      decision: "reject",
      message: "Add a ticket",
    });
    expect(decideSend(original, { decision: "allow", text: "Fix it [T-1]" })).toEqual({
      decision: "allow",
      text: "Fix it [T-1]",
      dispatchMode: undefined,
    });
  });

  it("prepares, then validates what was prepared, with only the admitted releases", () => {
    const seen: string[] = [];
    const hooks = registry({
      prepare: (intent) => ({
        ...intent,
        snapshot: { ...intent.snapshot, text: `${intent.snapshot.text} [T-1]` },
        dispatchMode: "steer",
      }),
      validate: (intent) => (seen.push(intent.snapshot.text), { decision: "allow" }),
    });
    expect(answerComposerIntent(hooks, mount)).toEqual({
      decision: "allow",
      text: "Fix it [T-1]",
      dispatchMode: "steer",
    });
    expect(seen).toEqual(["Fix it [T-1]"]);
    expect(hooks.asked).toEqual([
      ["prepare", true, false],
      ["validate", true, false],
    ]);
    expect(answerComposerIntent(registry({}), mount)).toEqual({ decision: "allow" });
  });

  it("validates an edited queued message without preparing it again, as web does", () => {
    const hooks = registry({
      prepare: (intent) => ({ ...intent, snapshot: { ...intent.snapshot, text: "changed" } }),
    });
    expect(answerComposerIntent(hooks, { ...mount, prepare: false })).toEqual({
      decision: "allow",
    });
    expect(hooks.asked).toEqual([["validate", true, false]]);
  });

  it("passes a rejection through, and answers failed when a hook throws", () => {
    expect(
      answerComposerIntent(
        registry({
          validate: () => ({ decision: "reject", message: "Add a ticket", contributionId: "x/y" }),
        }),
        mount,
      ),
    ).toEqual({ decision: "reject", message: "Add a ticket", contributionId: "x/y" });
    expect(
      answerComposerIntent(registry({ prepare: () => ({ message: "Too long" }) }), mount),
    ).toEqual({ decision: "reject", message: "Too long" });
    expect(
      answerComposerIntent(
        registry({
          validate: () => {
            throw new Error("boom");
          },
        }),
        mount,
      ),
    ).toBe("failed");
  });

  it("settles a wait once, and rejects one nothing answered in time", () => {
    const decisions: unknown[] = [];
    const wait = startIntentWait({ text: "a", dispatchMode: undefined }, (d) => decisions.push(d));
    wait.answer({ decision: "allow" });
    wait.fail();
    expect(decisions).toEqual([{ decision: "allow", text: "a", dispatchMode: undefined }]);
    const late = startIntentWait({ text: "a", dispatchMode: undefined }, (d) => decisions.push(d));
    late.timeOut();
    late.answer({ decision: "allow" });
    expect(decisions.at(-1)).toEqual({ decision: "reject", message: null });
    expect(decisions).toHaveLength(2);
  });
});
