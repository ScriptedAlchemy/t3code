import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { NativePageController } from "@t3tools/plugin-api/native";
import type { NativePluginScope } from "@t3tools/plugin-api/native-release";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
  resolveFeatureService,
  type FeatureServiceScope,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { ClientServiceContainer, ScopedClientServices } from "./clientFeatureServices.ts";

const isServiceError = Schema.is(FeatureServiceError);

/** A route owns its lease; it cannot supply a different principal or expand its scope. */
export function createNativeServiceSession(input: {
  readonly pluginId: string;
  readonly scope: NativePluginScope;
  readonly container: Promise<ClientServiceContainer | undefined>;
  readonly isCurrent: () => boolean;
}) {
  const lifetime = new AbortController();
  let leased: { container: ClientServiceContainer; services: ScopedClientServices } | undefined;
  let acquiring: Promise<typeof leased> | undefined;
  const current = () => !lifetime.signal.aborted && input.isCurrent();
  const scope: FeatureServiceScope | undefined =
    input.scope.environmentId === undefined ||
    (input.scope.threadId !== undefined && input.scope.projectId === undefined)
      ? undefined
      : input.scope.projectId === undefined
        ? { type: "environment", environmentId: EnvironmentId.make(input.scope.environmentId) }
        : input.scope.threadId === undefined
          ? {
              type: "project",
              environmentId: EnvironmentId.make(input.scope.environmentId),
              projectId: ProjectId.make(input.scope.projectId),
            }
          : {
              type: "thread",
              environmentId: EnvironmentId.make(input.scope.environmentId),
              projectId: ProjectId.make(input.scope.projectId),
              threadId: ThreadId.make(input.scope.threadId),
            };
  const acquire = () =>
    (acquiring ??= (async () => {
      const container = await input.container;
      if (!current() || scope === undefined || container === undefined) return undefined;
      const exit = await Effect.runPromiseExit(
        container.acquire({
          environmentId: scope.environmentId,
          projectId: scope.type === "environment" ? null : scope.projectId,
          threadId: scope.type === "thread" ? scope.threadId : null,
          session: container,
        }),
        { signal: lifetime.signal },
      );
      if (Exit.isFailure(exit)) return undefined;
      if (!current()) {
        await container.release(exit.value);
        return undefined;
      }
      leased = { container, services: exit.value };
      return leased;
    })());

  const service: NativePageController["service"] = async (localId, definition, value, options) => {
    if (!current() || options?.signal?.aborted)
      return { ok: false, code: "cancelled", retryable: false };
    if (scope === undefined) return { ok: false, code: "invalid-scope", retryable: false };
    if (definition.target !== "native")
      return { ok: false, code: "incompatible", retryable: false };
    const abort = new AbortController();
    const cancel = () => abort.abort();
    lifetime.signal.addEventListener("abort", cancel, { once: true });
    options?.signal?.addEventListener("abort", cancel, { once: true });
    try {
      // Interrupt this wait without cancelling the page's shared acquisition for other callers.
      const acquired = await Effect.runPromiseExit(Effect.promise(acquire), {
        signal: abort.signal,
      });
      if (!current() || abort.signal.aborted)
        return { ok: false, code: "cancelled", retryable: false };
      if (Exit.isFailure(acquired) || acquired.value === undefined)
        return { ok: false, code: "unavailable", retryable: false };
      const bound = acquired.value;
      const request = resolveFeatureService(localId, definition).pipe(
        Effect.provideService(
          FeatureServices,
          bound.container.bind(bound.services, input.pluginId),
        ),
        Effect.flatMap((binding) =>
          binding.status === "absent"
            ? Effect.fail(new FeatureServiceError({ reason: "unavailable" }))
            : binding.invoke(value),
        ),
        Effect.provideService(FeatureServiceInvocation, {
          scope,
          principal: { sessionId: "native-client" },
          pluginId: input.pluginId,
          consumerPluginId: input.pluginId,
        }),
        Effect.scoped,
        Effect.result,
      );
      const exit = await Effect.runPromiseExit(request, { signal: abort.signal });
      if (!current() || abort.signal.aborted)
        return { ok: false, code: "cancelled", retryable: false };
      if (Exit.isFailure(exit)) return { ok: false, code: "unavailable", retryable: false };
      if (Result.isFailure(exit.value))
        return {
          ok: false,
          code: "unavailable",
          retryable: false,
          ...(isServiceError(exit.value.failure) ? {} : { pluginError: exit.value.failure }),
        };
      return { ok: true, value: exit.value.success };
    } finally {
      lifetime.signal.removeEventListener("abort", cancel);
      options?.signal?.removeEventListener("abort", cancel);
    }
  };

  return {
    service,
    dispose() {
      lifetime.abort();
      if (leased !== undefined) {
        void leased.container.release(leased.services);
        leased = undefined;
      }
    },
  };
}
