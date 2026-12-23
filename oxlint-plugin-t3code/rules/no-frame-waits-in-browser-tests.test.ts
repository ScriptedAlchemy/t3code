import { describe } from "effect-rstest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const browserTest = createOxlintRuleHarness("t3code/no-frame-waits-in-browser-tests", {
  filename: "Widget.browser.test.tsx",
});
const unitTest = createOxlintRuleHarness("t3code/no-frame-waits-in-browser-tests", {
  filename: "widget.test.tsx",
});

describe("t3code/no-frame-waits-in-browser-tests", () => {
  browserTest.valid(
    "allows retrying assertions and the full fake timer set",
    [
      'it("debounces", async () => {',
      "  await using screen = await render(null);",
      "  using _timers = fakeTimers();",
      "  rs.advanceTimersByTime(200);",
      '  await expect.element(screen.getByRole("button")).toBeVisible();',
      "  await rs.waitFor(() => expect(onSave).toHaveBeenCalled());",
      "});",
    ].join("\n"),
  );
  browserTest.valid(
    "allows requestAnimationFrame inside mocks",
    [
      'rs.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {',
      "  callback(0);",
      "  return 0;",
      "});",
      "const frame = rs.fn((callback) => requestAnimationFrame(callback));",
      'rs.stubGlobal("requestAnimationFrame", (callback) => window.requestAnimationFrame(callback));',
      'stubGlobal("requestAnimationFrame", (callback) => requestAnimationFrame(callback));',
    ].join("\n"),
  );
  browserTest.valid(
    "allows timers outside a promise executor and other listeners",
    [
      "const id = setTimeout(() => undefined, 10);",
      'panel.addEventListener("click", () => undefined);',
      "const deferred = new Promise((resolve) => (finish = resolve));",
    ].join("\n"),
  );

  browserTest.invalid(
    "rejects a nextFrame helper",
    "const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));",
  );
  browserTest.invalid(
    "rejects requestAnimationFrame as the executor",
    "await new Promise(requestAnimationFrame);",
  );
  browserTest.invalid(
    "rejects window.requestAnimationFrame",
    "window.requestAnimationFrame(() => undefined);",
  );
  browserTest.valid(
    "allows a pass-through frame executor inside a mock implementation",
    "const paint = rs.fn(() => new Promise(requestAnimationFrame));",
  );
  browserTest.invalid(
    "rejects setTimeout inside a promise executor",
    "await new Promise((resolve) => setTimeout(resolve, 50));",
  );
  browserTest.invalid(
    "rejects transitionend listeners",
    'panel.addEventListener("transitionend", () => resolve(), { once: true });',
  );
  browserTest.invalid("rejects rs.useFakeTimers", "rs.useFakeTimers();");
  browserTest.invalid(
    "rejects a partial fakeTimers set",
    'const timers = fakeTimers({ toFake: ["setTimeout", "clearTimeout"] });',
  );

  unitTest.valid(
    "ignores files that are not browser tests",
    ["rs.useFakeTimers();", "await new Promise(requestAnimationFrame);"].join("\n"),
  );
});
