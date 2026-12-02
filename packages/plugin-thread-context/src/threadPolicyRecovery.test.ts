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
  const original = {
    scope,
    commandId: "policy-1",
    expectedBindingRevision: 4,
    selection: {
      kind: { pluginId: "fixture", localId: "review", contractVersion: "1" },
      configVersion: 1,
      config: { label: "Original review" },
    },
  };
  selection.config.label = "Edited later";
  expect(recovery.begin(scope, 9, selection)).toEqual({
    request: original,
    recoveryRequired: true,
  });
  const otherScope = { ...scope, environmentId: "other-environment" };
  expect(recovery.begin(otherScope, 1, selection)?.request.commandId).toBe("policy-2");

  recovery.missing(initial.request);
  const retry = recovery.get(scope)!;
  expect(retry).toEqual({ request: original, recoveryRequired: false });
  recovery.dispatched(retry.request);
  recovery.settleMutation(retry.request, true, { ok: false, uncertain: false });
  expect(recovery.get(scope)).toEqual({ request: original, recoveryRequired: true });
  recovery.settle(retry.request);
  expect(recovery.get(scope)).toBeUndefined();
  expect(recovery.get(otherScope)?.request.commandId).toBe("policy-2");

  const next = recovery.begin(scope, 5, selection)!;
  recovery.settle(initial.request);
  expect(recovery.get(scope)?.request).toMatchObject({
    commandId: "policy-3",
    expectedBindingRevision: 5,
    selection: { config: { label: "Edited later" } },
  });
  recovery.settleMutation(next.request, false, { ok: false, uncertain: false });
  expect(recovery.get(scope)).toBeUndefined();
});
