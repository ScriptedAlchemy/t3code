import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { PluginRuntimeParams } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  featureBridgeAvailability,
  featureBridgeCollectionAvailability,
  featureBridgeCommandAvailability,
  featureBridgeSubscriptionAvailability,
  type FeatureBridgeContext,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import type {
  FeatureAvailability,
  FeatureClient,
  FeatureCommandResult,
  FeatureProjectCollectionUpdate,
  FeatureResult,
  FeatureSubscriptionResult,
} from "@t3tools/plugin-api/feature-client";
import type { FeatureSubscriptionUpdate } from "@t3tools/plugin-api/feature-subscription";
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

const availability = (selected: { readonly available: boolean }): FeatureAvailability =>
  selected.available ? { available: true } : (selected as FeatureAvailability);

/**
 * The bridge refuses before the host's handler runs with a bare `{ ok: false, code }`: `forbidden`,
 * `invalid-input`, `unavailable`, `busy` (no room, try again) or the page's own `cancelled`.
 */
type BridgeRefusal = { readonly ok: false; readonly code: string; readonly retryable?: boolean };
const bridgeRefusal = (answer: unknown) => {
  if (!isResult(answer) || answer.ok) return null;
  const { code, retryable } = answer as BridgeRefusal;
  if (code === "busy") return { code: "unavailable" as const, retryable: true };
  return { code: code as "forbidden", retryable: retryable ?? false };
};

const watchEnded = (answer: unknown): FeatureSubscriptionResult => {
  if (!isResult(answer)) return { ok: false, code: "unavailable", retryable: false };
  if (answer.ok) return { ok: true, value: undefined };
  return { ok: false, ...bridgeRefusal(answer)! };
};

/** The signal a watch's updates see: the caller's, or one that never aborts. */
const updateSignal = (signal: AbortSignal | undefined) => signal ?? new AbortController().signal;

/**
 * A page's reads over one bridge method: its own client's, or a screen view's of another project. The
 * page encodes the input and decodes the answer with the plugin's own schemas.
 */
export function bridgedInvoke(
  bridge: Pick<PluginRuntimeClient, "request">,
  method: "feature.invoke" | "screenView.readProject",
): FeatureClient["invoke"] {
  return async (identity, operation, input, options) => {
    const failed = { ok: false, code: "invalid-input", retryable: false } as const;
    let encoded: unknown;
    try {
      encoded = codec(operation.input as Codec).encode(input);
    } catch {
      return failed;
    }
    const answer = await bridge.request(
      method,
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
  };
}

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
    invoke: bridgedInvoke(bridge, "feature.invoke"),
    commandAvailability: (identity, domainId, command, scope) =>
      availability(featureBridgeCommandAvailability(context, identity, domainId, command, scope)),
    command: async (identity, domainId, command, input, options) => {
      const { commandId } = options;
      const failed = (code: "invalid-input" | "unavailable" | "internal", uncertain = false) =>
        ({ ok: false, commandId, code, retryable: uncertain, uncertain }) as const;
      let encoded: unknown;
      try {
        encoded = codec(command.input as Codec).encode(input);
      } catch {
        return failed("invalid-input");
      }
      const answer = await bridge.request(
        "feature.command",
        {
          identity: {
            pluginId: identity.pluginId,
            releaseId: identity.releaseId,
            hostApiVersion: identity.hostApiVersion,
          },
          domainId,
          command: {
            localId: command.localId,
            version: command.version,
            ...(command.scope === undefined ? {} : { scope: command.scope }),
          },
          input: encoded,
          // The host decodes and checks the scope again.
          scope: options.scope as PluginRuntimeParams<"feature.command">["scope"],
          commandId,
          ...(options.confirmed && { confirmed: options.confirmed }),
          ...(options.expectedRevision === undefined
            ? {}
            : { expectedRevision: options.expectedRevision }),
          ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
        },
        options.signal,
      );
      // The host may have sent it: an answer the page cannot read leaves the outcome uncertain.
      if (!isResult(answer)) return failed("unavailable", true);
      const result = answer as unknown as FeatureCommandResult<unknown, unknown>;
      if (!("commandId" in result)) {
        // Cancelled by this page after sending: the server may still have run it.
        if (options.signal?.aborted)
          return { ok: false, commandId, code: "cancelled", retryable: true, uncertain: true };
        const refusal = bridgeRefusal(answer);
        return refusal === null
          ? failed("internal", true)
          : { ok: false, commandId, ...refusal, uncertain: false };
      }
      if (result.commandId !== commandId) return failed("internal", true);
      try {
        if (!result.ok)
          return result.pluginError === undefined
            ? (result as never)
            : {
                ...result,
                pluginError: codec(command.error as Codec).decode(result.pluginError) as never,
              };
        return { ...result, value: codec(command.output as Codec).decode(result.value) as never };
      } catch {
        return failed("internal", true);
      }
    },
    subscriptionAvailability: (identity, subscription, scope) =>
      availability(featureBridgeSubscriptionAvailability(context, identity, subscription, scope)),
    watch: async (identity, subscription, options) => {
      const signal = updateSignal(options.signal);
      const decodeState = codec(subscription.state as Codec).decode;
      const answer = await bridge.request(
        "feature.watch",
        {
          identity: {
            pluginId: identity.pluginId,
            releaseId: identity.releaseId,
            hostApiVersion: identity.hostApiVersion,
          },
          subscription: {
            localId: subscription.localId,
            version: subscription.version,
            domainId: subscription.domainId,
          },
          scope: options.scope as PluginRuntimeParams<"feature.watch">["scope"],
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        },
        options.signal,
        (frame) => {
          const update = frame as FeatureSubscriptionUpdate<unknown>;
          return options.onUpdate(
            (update.type === "resync"
              ? update
              : {
                  ...update,
                  snapshot: { ...update.snapshot, state: decodeState(update.snapshot.state) },
                }) as Parameters<typeof options.onUpdate>[0],
            { signal },
          );
        },
      );
      return watchEnded(answer);
    },
    projectCollectionAvailability: (identity, collectionId, scope) =>
      availability(featureBridgeCollectionAvailability(context, identity, collectionId, scope)),
    watchProjectCollection: async (identity, collectionId, options) => {
      const signal = updateSignal(options.signal);
      const answer = await bridge.request(
        "feature.watchProjectCollection",
        {
          identity: {
            pluginId: identity.pluginId,
            releaseId: identity.releaseId,
            hostApiVersion: identity.hostApiVersion,
          },
          collectionId,
          scope: options.scope as PluginRuntimeParams<"feature.watchProjectCollection">["scope"],
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        },
        options.signal,
        (frame) => options.onUpdate(frame as FeatureProjectCollectionUpdate, { signal }),
      );
      return watchEnded(answer);
    },
  };
}
