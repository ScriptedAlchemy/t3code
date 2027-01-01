import { describe, expect, it } from "@rstest/core";

import {
  answerFeatureInvoke,
  featureBridgeAvailability,
  ownsFeatureScope,
} from "./featureBridge.ts";
import type { FeatureBridgeContext, FeatureInvokeParams } from "./featureBridge.ts";

const identity = { pluginId: "tracedecay/workspace", releaseId: "r1", hostApiVersion: "1" };
const context: FeatureBridgeContext = {
  owner: { environmentId: "env", projectId: "p", threadId: "t" },
  config: {
    environment: { environmentId: "env" },
    featurePlugins: [
      {
        ...identity,
        available: true,
        generation: "g1",
        operations: [{ localId: "graph", version: "1", scope: "project", access: "read" }],
      },
    ] as unknown as FeatureBridgeContext["config"]["featurePlugins"],
  },
  canRead: true,
  canReadFiles: false,
  canOperate: false,
};
const params = (overrides: Partial<FeatureInvokeParams> = {}): FeatureInvokeParams =>
  ({
    identity,
    operation: { localId: "graph", version: "1", scope: "project", access: "read" },
    input: { q: 1 },
    scope: { type: "project", environmentId: "env", projectId: "p" },
    ...overrides,
  }) as FeatureInvokeParams;

describe("feature bridge", () => {
  it("binds a client to its owner's project and thread", () => {
    expect(
      ownsFeatureScope(context.owner, { type: "project", environmentId: "env", projectId: "p" }),
    ).toBe(true);
    expect(
      ownsFeatureScope(context.owner, { type: "project", environmentId: "env", projectId: "q" }),
    ).toBe(false);
    expect(
      ownsFeatureScope(context.owner, { environmentId: "env", projectId: "p", threadId: "t" }),
    ).toBe(true);
    expect(
      ownsFeatureScope(context.owner, { environmentId: "env", projectId: "p", threadId: "u" }),
    ).toBe(false);
    expect(ownsFeatureScope(context.owner, { type: "environment", environmentId: "other" })).toBe(
      false,
    );
  });

  it("answers availability from the host's snapshot", () => {
    const operation = { localId: "graph", version: "1", scope: "project", access: "read" } as const;
    const scope = { type: "project", environmentId: "env", projectId: "p" } as const;
    expect(featureBridgeAvailability(context, identity, operation, scope)).toEqual({
      available: true,
      generation: "g1",
    });
    expect(
      featureBridgeAvailability(context, identity, { ...operation, requiresCheckout: true }, scope),
    ).toEqual({ available: false, code: "forbidden" });
    expect(
      featureBridgeAvailability({ ...context, canRead: false }, identity, operation, scope),
    ).toEqual({ available: false, code: "forbidden" });
    expect(
      featureBridgeAvailability(context, { ...identity, releaseId: "r0" }, operation, scope),
    ).toEqual({ available: false, code: "incompatible" });
  });

  it("re-checks each read on the host and runs it with the expected generation", async () => {
    const calls: unknown[] = [];
    const invoke = async (input: FeatureInvokeParams, generation: string) => {
      calls.push([input.input, generation]);
      return { ok: true as const, value: "answer" };
    };
    const signal = new AbortController().signal;
    expect(await answerFeatureInvoke(context, params(), signal, invoke)).toEqual({
      ok: true,
      value: "answer",
    });
    expect(
      await answerFeatureInvoke(
        context,
        params({ scope: { type: "project", environmentId: "env", projectId: "q" } } as never),
        signal,
        invoke,
      ),
    ).toEqual({ ok: false, code: "invalid-scope", retryable: false });
    expect(await answerFeatureInvoke(null, params(), signal, invoke)).toEqual({
      ok: false,
      code: "cancelled",
      retryable: false,
    });
    expect(calls).toEqual([[{ q: 1 }, "g1"]]);
  });
});
