import { expect, it } from "vite-plus/test";

import { createCommandRecovery } from "./commandRecovery.ts";

it("retains the original receipt identity when recovery is denied and later succeeds", () => {
  let next = 0;
  const recovery = createCommandRecovery(() => `command-${++next}`);
  const first = recovery.begin("environment/project/thread")!;
  recovery.settle("environment/project/thread", first, { ok: false, uncertain: true });
  const denied = recovery.begin("environment/project/thread")!;
  recovery.settle("environment/project/thread", denied, { ok: false, uncertain: false });
  const restored = recovery.begin("environment/project/thread")!;
  expect(restored.commandId).toBe(first.commandId);
  expect(restored.recovering).toBe(true);
  recovery.settle("environment/project/thread", restored, { ok: true });
  expect(recovery.begin("environment/project/thread")).toEqual({
    commandId: "command-2",
    recovering: false,
  });
});

it("does not let an older completion discard a newer command or another scope", () => {
  let next = 0;
  const recovery = createCommandRecovery(() => `command-${++next}`);
  const first = recovery.begin("thread-a")!;
  const other = recovery.begin("thread-b")!;
  recovery.settle("thread-a", first, { ok: true });
  const nextAttempt = recovery.begin("thread-a")!;
  recovery.settle("thread-a", first, { ok: true });
  expect(recovery.begin("thread-a")?.commandId).toBe(nextAttempt.commandId);
  expect(recovery.begin("thread-b")?.commandId).toBe(other.commandId);
  recovery.settle("thread-b", other, { ok: false, uncertain: false });
  expect(recovery.has("thread-b")).toBe(false);
});
