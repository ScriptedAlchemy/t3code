import { resolveFeatureOperation } from "@t3tools/client-runtime/rpc/feature-operations";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { FeatureOperation, FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type { FeatureInvocationScope, FeatureResult } from "@t3tools/plugin-api/feature-client";
import type { NativePageController } from "@t3tools/plugin-api/native";

export function createNativeServerReadSession(
  owner: NativePageController["scope"],
  release: FeaturePluginIdentity,
  isCurrent: () => boolean,
  transport: {
    readonly snapshot: () => {
      readonly config: Pick<ServerConfig, "environment" | "featurePlugins"> | null;
      readonly session: RpcSession | null;
      readonly canRead: boolean;
    };
    readonly subscribe: (listener: () => void) => () => void;
    readonly invoke: <Input, Output, Error>(
      identity: FeaturePluginIdentity,
      operation: FeatureOperation<Input, Output, Error>,
      input: Input,
      binding: {
        readonly scope: FeatureInvocationScope;
        readonly session: RpcSession;
        readonly generation: string;
        readonly signal: AbortSignal;
      },
    ) => Promise<FeatureResult<Output, Error>>;
  },
) {
  const { environmentId, projectId, threadId } = owner;
  const { pluginId, releaseId, hostApiVersion } = release;
  const identity = { pluginId, releaseId, hostApiVersion };
  const lifetime = new AbortController();
  const read: NativePageController["readServer"] = async (definition, input, options) => {
    const caller = options?.signal;
    const cancelled = { ok: false, code: "cancelled", retryable: false } as const;
    if (lifetime.signal.aborted || caller?.aborted || !isCurrent()) return cancelled;
    const operation = { ...definition };
    if (!environmentId || operation.access !== "read")
      return { ok: false, code: "invalid-scope", retryable: false };
    let scope: FeatureInvocationScope;
    if (operation.scope === "environment") scope = { type: "environment", environmentId };
    else if (operation.scope === "project" && projectId)
      scope = { type: "project", environmentId, projectId };
    else if (operation.scope === "thread" && projectId && threadId)
      scope = { environmentId, projectId, threadId };
    else return { ok: false, code: "invalid-scope", retryable: false };
    const { config, session, canRead } = transport.snapshot();
    if (session === null) return { ok: false, code: "unavailable", retryable: true };
    if (!canRead) return { ok: false, code: "forbidden", retryable: false };
    const selected = resolveFeatureOperation(config, identity, operation, scope);
    if (!selected.available)
      return { ok: false, code: selected.code, retryable: selected.code === "unavailable" };
    const request = new AbortController();
    const abort = () => request.abort();
    const check = () => {
      if (request.signal.aborted) return;
      if (!isCurrent()) {
        abort();
        return;
      }
      const current = transport.snapshot();
      const active = resolveFeatureOperation(current.config, identity, operation, scope);
      if (
        current.session !== session ||
        !current.canRead ||
        !active.available ||
        active.generation !== selected.generation
      )
        abort();
    };
    lifetime.signal.addEventListener("abort", abort);
    caller?.addEventListener("abort", abort);
    const unsubscribe = transport.subscribe(check);
    try {
      if (lifetime.signal.aborted || caller?.aborted) abort();
      check();
      if (request.signal.aborted) return cancelled;
      const result = await transport.invoke(identity, operation, input, {
        scope,
        session,
        generation: selected.generation,
        signal: request.signal,
      });
      check();
      return request.signal.aborted ? cancelled : result;
    } finally {
      unsubscribe();
      lifetime.signal.removeEventListener("abort", abort);
      caller?.removeEventListener("abort", abort);
    }
  };
  return { read, dispose: () => lifetime.abort() };
}
