import { expect, it } from "vite-plus/test";

import { createThreadPolicyRecovery } from "./threadPolicyRecovery.ts";

it("retains the exact scoped policy request across recovery and only releases its own attempt", () => {
  let id = 0;
  const recovery = createThreadPolicyRecovery(() => `policy-${++id}`);
  const scope = { environmentId: "environment", projectId: "project", threadId: "thread" };
  const selection = {
    kind: { pluginId: "fixture", localId: "review", contractVersion: "1" },
    configVersion: 1,
    config: { label: "Original review" },
  };
  const initial = recovery.begin(scope, 4, selection)!;
  selection.config.label = "Edited later";
  expect(initial.request.selection.config).toEqual({ label: "Original review" });
  expect(Object.isFrozen(initial.request.selection.config)).toBe(true);
  expect(recovery.begin(scope, 9, selection)).toBe(initial);
  expect(initial.recoveryRequired).toBe(true);

  recovery.missing(initial.request);
  const retry = recovery.get(scope)!;
  expect(retry.recoveryRequired).toBe(false);
  expect(retry.request).toBe(initial.request);
  expect(retry.request.expectedBindingRevision).toBe(4);
  recovery.dispatched(retry.request);
  expect(recovery.get(scope)?.recoveryRequired).toBe(true);
  recovery.settleMutation(retry.request, true, { ok: false, uncertain: false });
  expect(recovery.get(scope)?.request).toBe(initial.request);
  recovery.settle(retry.request);
  expect(recovery.get(scope)).toBeUndefined();

  const next = recovery.begin(scope, 5, selection)!;
  expect(next.request.commandId).not.toBe(initial.request.commandId);
  recovery.settle(initial.request);
  expect(recovery.get(scope)).toBe(next);
  recovery.settleMutation(next.request, false, { ok: false, uncertain: false });
  expect(recovery.get(scope)).toBeUndefined();
  const other = recovery.begin({ ...scope, environmentId: "other-environment" }, 1, selection)!;
  expect(other.request.commandId).not.toBe(next.request.commandId);
  expect(recovery.get(scope)).toBeUndefined();
});
