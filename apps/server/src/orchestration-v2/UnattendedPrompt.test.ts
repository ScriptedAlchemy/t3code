import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { promptWasNeverSent, unattendedPromptNotice } from "./UnattendedPrompt.ts";

it("calls a prompt unsent only when its run's history proves it", () => {
  const startedAt = DateTime.makeUnsafe("2026-12-23T00:00:00.000Z");
  const starting = { status: "starting", startedAt: null } as const;
  assert.isTrue(promptWasNeverSent(starting, ["queued", "starting"]));
  // An older version's shutdown set the run back to starting after it was handed over.
  assert.isFalse(promptWasNeverSent(starting, ["starting", "running", "starting"]));
  assert.isFalse(promptWasNeverSent(starting, []), "no history is no proof");
  assert.isFalse(promptWasNeverSent({ status: "starting", startedAt }, ["starting"]));
  assert.isFalse(promptWasNeverSent({ status: "running", startedAt }, ["starting", "running"]));
});

it("names a long prompt by its first line and says how to run it again", () => {
  const notice = unattendedPromptNotice(`${"word ".repeat(100)}\nsecond line`, "startup");
  assert.include(notice, "T3 Code restarted while sending this prompt");
  assert.include(notice, "press Resume, or copy the prompt from this thread and send it.");
  assert.match(notice, /Prompt: "(word )+.*…"$/u);
  assert.notInclude(notice, "second line");
  assert.isBelow(notice.length, 400);
  assert.include(unattendedPromptNotice("Tidy up.", "shutdown"), "T3 Code shut down while");
});
