import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicyReadInput,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
} from "@t3tools/contracts/threadPolicy";
import type { FeatureThreadPolicyResult } from "@t3tools/plugin-api/feature-client";
import { expect, it } from "@rstest/core";

import { createFeatureClientLifetime } from "./featureClientLifetime";
import { createHostThreadPolicyClient } from "./hostThreadPolicyClient";

const owner = () => ({ environmentId: "environment", projectId: "project", threadId: "thread" });
const request = () => ({
  scope: owner(),
  commandId: "policy-command",
  expectedBindingRevision: 1,
  selection: {
    kind: { pluginId: "fixture", localId: "review", contractVersion: "1" },
    configVersion: 1,
    config: { label: "Original" },
  },
});
const unavailable = async () => ({
  ok: false as const,
  code: "unavailable" as const,
  retryable: true,
  uncertain: false,
});

it("captures public requests before asynchronous work and refuses every off-surface scope", async () => {
  const gate = Promise.withResolvers<void>();
  const sourceOwner = owner();
  const reads: ThreadPolicyReadInput[] = [];
  const mutations: ThreadPolicyRebindRequest[] = [];
  const client = createHostThreadPolicyClient({
    owner: sourceOwner,
    connectedEnvironmentId: sourceOwner.environmentId,
    canRead: true,
    canOperate: true,
    lifetime: createFeatureClientLifetime(),
    read: async (input) => {
      await gate.promise;
      reads.push(input);
      return {
        ok: true,
        value: {
          binding: BUILTIN_CHAT_POLICY_BINDING,
          availability: { available: false, reason: "unavailable" },
          history: { entries: [], nextBeforeRevision: null },
        },
      };
    },
    rebind: async (input) => {
      await gate.promise;
      mutations.push(input);
      return {
        ok: true,
        value: {
          status: "committed",
          commandId: input.commandId,
          binding: { ...input.selection, revision: input.expectedBindingRevision + 1 },
          sequence: 1,
          replayed: false,
        },
      };
    },
    recover: unavailable,
  });
  const input = request();
  const readOptions = { scope: owner(), limit: 5 };
  const mutation = client.rebind(input);
  const reading = client.read(readOptions);
  input.scope.threadId = "other-thread";
  input.scope.projectId = "other-project";
  input.commandId = "different-command";
  input.expectedBindingRevision = 9;
  input.selection.config.label = "Edited after invocation";
  readOptions.scope.environmentId = "other-environment";
  readOptions.limit = 50;
  sourceOwner.threadId = "changed-owner";

  for (const key of ["environmentId", "projectId", "threadId"] as const) {
    const scope = { ...owner(), [key]: "outside" };
    expect(client.availability(scope, "read")).toEqual({ available: false, code: "invalid-scope" });
    expect(await client.rebind({ ...request(), scope })).toMatchObject({
      ok: false,
      code: "invalid-scope",
      uncertain: false,
    });
    expect(await client.recover({ ...request(), scope })).toMatchObject({
      ok: false,
      code: "invalid-scope",
      uncertain: false,
    });
  }
  gate.resolve();
  expect((await mutation).ok).toBe(true);
  expect((await reading).ok).toBe(true);
  expect(mutations).toEqual([request()]);
  expect(reads).toEqual([{ scope: owner(), limit: 5 }]);
  expect(Object.isFrozen(mutations[0]?.scope)).toBe(true);
  expect(Object.isFrozen(mutations[0]?.selection.config)).toBe(true);
});

it("retains mutation uncertainty when the surface closes and never dispatches from a closed or unprivileged port", async () => {
  const lifetime = createFeatureClientLifetime();
  const pending = Promise.withResolvers<FeatureThreadPolicyResult<ThreadPolicyRebindResult>>();
  const signals: AbortSignal[] = [];
  const options = {
    owner: owner(),
    connectedEnvironmentId: "environment",
    canRead: true,
    canOperate: true,
    lifetime,
    read: unavailable,
    rebind: (_input: ThreadPolicyRebindRequest, inputOptions: { readonly signal: AbortSignal }) => {
      signals.push(inputOptions.signal);
      return pending.promise;
    },
    recover: unavailable,
  };
  const client = createHostThreadPolicyClient(options);
  const mutation = client.rebind(request());
  expect(signals).toHaveLength(1);
  lifetime.dispose();
  expect(signals[0]?.aborted).toBe(true);
  pending.resolve({ ok: false, code: "unavailable", retryable: true, uncertain: true });
  expect(await mutation).toMatchObject({ ok: false, code: "cancelled", uncertain: true });
  expect(await client.rebind(request())).toMatchObject({
    ok: false,
    code: "cancelled",
    uncertain: false,
  });
  expect(signals).toHaveLength(1);

  const readOnly = createHostThreadPolicyClient({
    ...options,
    canOperate: false,
    lifetime: createFeatureClientLifetime(),
  });
  expect(readOnly.availability(owner(), "read")).toEqual({ available: true });
  expect(await readOnly.rebind(request())).toMatchObject({
    ok: false,
    code: "forbidden",
    uncertain: false,
  });
  expect(await readOnly.recover(request())).toMatchObject({
    ok: false,
    code: "forbidden",
    uncertain: false,
  });
  expect(signals).toHaveLength(1);
});
