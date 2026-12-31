import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { PluginRuntimeParams } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  featureBridgeAvailability,
  type FeatureBridgeContext,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import type { FeatureClient, FeatureResult } from "@t3tools/plugin-api/feature-client";
import * as Schema from "effect/Schema";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";

type Codec = Schema.Codec<unknown, unknown>;
const compiled = new WeakMap<
  Codec,
  { encode: (value: unknown) => unknown; decode: (value: unknown) => unknown }
>();
/** Each plugin brings its own operation schemas, so they compile once per schema, not per module. */
function codec(schema: Codec) {
  let entry = compiled.get(schema);
  if (!entry) {
    const encode = Schema.encodeSync(schema);
    const decode = Schema.decodeSync(schema);
    compiled.set(schema, (entry = { encode, decode }));
  }
  return entry;
}

const isResult = (value: unknown): value is FeatureResult<unknown, unknown> =>
  typeof value === "object" && value !== null && "ok" in value;

/**
 * The runtime page's feature client. Availability is answered from the host's snapshot; each read
 * crosses the bridge, where the host checks it again before it reaches the server.
 */
export function createBridgedFeatureClient(
  bridge: Pick<PluginRuntimeClient, "request">,
  context: FeatureBridgeContext,
): FeatureClient {
  return {
    ...unavailableFeatureClient,
    availability: (identity, operation, scope) => {
      const available = featureBridgeAvailability(context, identity, operation, scope);
      return available.available ? { available: true } : available;
    },
    invoke: async (identity, operation, input, options) => {
      const failed = { ok: false, code: "invalid-input", retryable: false } as const;
      let encoded: unknown;
      try {
        encoded = codec(operation.input as Codec).encode(input);
      } catch {
        return failed;
      }
      const answer = await bridge.request(
        "feature.invoke",
        {
          identity: {
            pluginId: identity.pluginId,
            releaseId: identity.releaseId,
            hostApiVersion: identity.hostApiVersion,
          },
          operation: {
            localId: operation.localId,
            version: operation.version,
            scope: operation.scope,
            access: operation.access,
            ...(operation.requiresCheckout === undefined
              ? {}
              : { requiresCheckout: operation.requiresCheckout }),
          },
          input: encoded,
          // The host decodes and checks the scope again.
          scope: options.scope as PluginRuntimeParams<"feature.invoke">["scope"],
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
        },
        options.signal,
      );
      if (!isResult(answer)) return { ok: false, code: "unavailable", retryable: false };
      if (!answer.ok) {
        if (answer.pluginError === undefined) return answer as never;
        try {
          return {
            ...answer,
            pluginError: codec(operation.error as Codec).decode(answer.pluginError) as never,
          };
        } catch {
          return { ok: false, code: "unavailable", retryable: false };
        }
      }
      try {
        return { ok: true, value: codec(operation.output as Codec).decode(answer.value) as never };
      } catch {
        return { ok: false, code: "unavailable", retryable: false };
      }
    },
  };
}
