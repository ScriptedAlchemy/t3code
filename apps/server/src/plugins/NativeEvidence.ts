import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { PluginOperationJson, type PluginReadScope } from "@t3tools/contracts/plugins";
import type { FeatureOperation } from "@t3tools/plugin-api/feature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { FeaturePrincipal, FeatureRuntime } from "./FeatureRuntime.ts";

export type EvidenceRuntime = Pick<FeatureRuntime["Service"], "catalog" | "invoke">;
const json = Schema.decodeUnknownEffect(PluginOperationJson);

/** The native service fixes the operation and scope. No agent-supplied operation names or grants. */
export const contributions = Effect.fn("NativeEvidence.contributions")(function* <I, O, E>(
  runtime: EvidenceRuntime | undefined,
  operation: FeatureOperation<I, O, E>,
  scope: PluginReadScope,
  input: I,
  principal: FeaturePrincipal,
  current = Effect.succeed(true),
  selected?: string,
) {
  if (
    !runtime ||
    !principal.scopes.includes(AuthOrchestrationReadScope) ||
    (operation.requiresCheckout && !principal.scopes.includes(AuthFilesystemReadScope)) ||
    (scope.type ?? "thread") !== operation.scope
  )
    return [];
  const sources = runtime.catalog.flatMap(
    ({ pluginId, releaseId, generation, available, operations }) =>
      available &&
      generation &&
      (selected === undefined || pluginId === selected) &&
      operations.some(
        ({ localId, access, version, scope }) =>
          localId === operation.localId &&
          access === "read" &&
          version === operation.version &&
          scope === operation.scope,
      )
        ? [{ pluginId, releaseId, generation }]
        : [],
  );
  if (!sources.length || !(yield* current)) return [];
  const decode = Schema.decodeUnknownEffect(operation.output);
  const replies = yield* Effect.forEach(
    sources.slice(0, 4),
    (source) =>
      Effect.gen(function* () {
        const requestId = SecureRandom.uuidV4Unsafe();
        const { value, requestId: returned } = yield* runtime.invoke(
          {
            ...source,
            operationId: operation.localId,
            operationVersion: operation.version,
            requestId,
            scope,
            input: yield* json(input),
            deadlineMs: operation.requiresCheckout ? 1500 : 250,
          },
          principal,
        );
        if (returned !== requestId) return [];
        return [{ ...source, value: yield* decode(value) }];
      }).pipe(Effect.orElseSucceed(() => [])),
    { concurrency: 4 },
  );
  if (!(yield* current)) return [];
  return replies
    .flat()
    .filter((source) =>
      runtime.catalog.some(
        (entry) =>
          entry.available &&
          entry.pluginId === source.pluginId &&
          entry.releaseId === source.releaseId &&
          entry.generation === source.generation,
      ),
    );
});
