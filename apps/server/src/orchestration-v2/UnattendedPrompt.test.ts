import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { promptWasNeverSent, unattendedPromptNotice } from "./UnattendedPrompt.ts";

it("calls a prompt unsent only while its first start has not been stored as running", () => {
  const startedAt = DateTime.makeUnsafe("2026-12-23T00:00:00.000Z");
  assert.isTrue(promptWasNeverSent({ status: "starting", startedAt: null }));
  assert.isFalse(promptWasNeverSent({ status: "starting", startedAt }));
  assert.isFalse(promptWasNeverSent({ status: "running", startedAt }));
  assert.isFalse(promptWasNeverSent({ status: "running", startedAt: null }));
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
