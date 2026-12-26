import {
  ThreadPolicyReadInput,
  ThreadPolicyRebindRequest,
  ThreadPolicyScope,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
  type ThreadPolicyState,
} from "@t3tools/contracts/threadPolicy";
import type {
  FeatureScope,
  FeatureThreadPolicyClient,
  FeatureThreadPolicyRequestOptions,
  FeatureThreadPolicyResult,
} from "@t3tools/plugin-api/feature-client";
import * as Schema from "effect/Schema";

import type { FeatureClientLifetime } from "./featureClientLifetime";

type RequestOptions = FeatureThreadPolicyRequestOptions & { readonly signal: AbortSignal };

interface HostThreadPolicyClientOptions {
  /** A project-scoped owner has no thread, so it admits no policy request. */
  readonly owner: {
    readonly environmentId: string;
    readonly projectId?: string | null;
    readonly threadId?: string | null;
  };
  readonly connectedEnvironmentId: string | null;
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly lifetime: FeatureClientLifetime;
  readonly read: (
    input: ThreadPolicyReadInput,
    options: RequestOptions,
  ) => Promise<FeatureThreadPolicyResult<ThreadPolicyState>>;
  readonly rebind: (
    input: ThreadPolicyRebindRequest,
    options: RequestOptions,
  ) => Promise<FeatureThreadPolicyResult<ThreadPolicyRebindResult>>;
  readonly recover: (
    input: ThreadPolicyRebindRequest,
    options: RequestOptions,
  ) => Promise<FeatureThreadPolicyResult<ThreadPolicyRecoveryResult>>;
}

const isScope = Schema.is(ThreadPolicyScope);

function freezeValue(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const nested of Object.values(value)) freezeValue(nested);
  Object.freeze(value);
}

const failure = (
  code: "invalid-scope" | "invalid-input" | "forbidden" | "unavailable" | "cancelled",
  uncertain = false,
): FeatureThreadPolicyResult<never> => ({
  ok: false,
  code,
  retryable: code === "unavailable",
  uncertain,
});

export function createHostThreadPolicyClient(
  options: HostThreadPolicyClientOptions,
): FeatureThreadPolicyClient {
  const owner = Object.freeze({
    environmentId: options.owner.environmentId,
    projectId: options.owner.projectId ?? null,
    threadId: options.owner.threadId ?? null,
  });
  const availability: FeatureThreadPolicyClient["availability"] = (scope, action) => {
    if (!options.lifetime.isActive()) return { available: false, code: "unavailable" };
    if (
      owner.threadId === null ||
      !isScope(scope) ||
      scope.environmentId !== owner.environmentId ||
      scope.projectId !== owner.projectId ||
      scope.threadId !== owner.threadId
    )
      return { available: false, code: "invalid-scope" };
    if (action === "read" ? !options.canRead : !options.canOperate)
      return { available: false, code: "forbidden" };
    if (options.connectedEnvironmentId === null) return { available: false, code: "unavailable" };
    if (options.connectedEnvironmentId !== scope.environmentId)
      return { available: false, code: "invalid-scope" };
    return { available: true };
  };

  const call = async <Input extends { readonly scope: FeatureScope }, Output>(
    input: unknown,
    schema: Schema.Codec<Input, unknown>,
    action: "read" | "rebind" | "recover",
    requestOptions: FeatureThreadPolicyRequestOptions,
    run: (input: Input, options: RequestOptions) => Promise<FeatureThreadPolicyResult<Output>>,
  ): Promise<FeatureThreadPolicyResult<Output>> => {
    if (!options.lifetime.isActive() || requestOptions.signal?.aborted) return failure("cancelled");
    let captured: Input;
    try {
      // The public Promise call must capture caller-owned data before its first asynchronous wait.
      const validated = Schema.decodeSync(schema, { onExcessProperty: "error" })(input);
      const codec = Schema.fromJsonString(schema);
      captured = Schema.decodeSync(codec)(Schema.encodeSync(codec)(validated));
      freezeValue(captured);
    } catch {
      return failure("invalid-input");
    }
    const available = availability(captured.scope, action);
    if (!available.available)
      return failure(available.code === "incompatible" ? "unavailable" : available.code);
    const request = options.lifetime.begin(requestOptions.signal);
    if (request === null) return failure("cancelled");
    try {
      if (request.signal.aborted) return failure("cancelled");
      const result = await run(captured, {
        signal: request.signal,
        ...(requestOptions.deadlineMs === undefined
          ? {}
          : { deadlineMs: requestOptions.deadlineMs }),
      });
      return request.signal.aborted ? failure("cancelled", action === "rebind") : result;
    } catch {
      return failure(request.signal.aborted ? "cancelled" : "unavailable", action === "rebind");
    } finally {
      request.release();
    }
  };

  return {
    availability,
    read: async (request) => {
      // A project scope names no thread, so it is outside this port rather than malformed.
      if (!isScope(request.scope)) return failure("invalid-scope");
      const { environmentId, projectId, threadId } = request.scope;
      return call(
        {
          scope: { environmentId, projectId, threadId },
          ...(request.beforeRevision === undefined
            ? {}
            : { beforeRevision: request.beforeRevision }),
          ...(request.limit === undefined ? {} : { limit: request.limit }),
        },
        ThreadPolicyReadInput,
        "read",
        request,
        options.read,
      );
    },
    rebind: (request, requestOptions = {}) =>
      call(request, ThreadPolicyRebindRequest, "rebind", requestOptions, options.rebind),
    recover: (request, requestOptions = {}) =>
      call(request, ThreadPolicyRebindRequest, "recover", requestOptions, options.recover),
  };
}
