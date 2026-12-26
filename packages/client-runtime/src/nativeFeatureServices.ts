import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NativePageController } from "@t3tools/plugin-api/native";

import {
  invokeClientService,
  type ClientServiceContainer,
  type ClientServiceOwner,
} from "./clientFeatureServices.ts";

const refused = (code: "cancelled" | "invalid-scope" | "unavailable") =>
  ({ ok: false, code, retryable: false }) as const;

function routeOwner(
  { environmentId, projectId, threadId }: NativePageController["scope"],
  session: object,
): ClientServiceOwner | null {
  if (environmentId === undefined || (threadId !== undefined && projectId === undefined))
    return null;
  return {
    environmentId: EnvironmentId.make(environmentId),
    projectId: projectId === undefined ? null : ProjectId.make(projectId),
    threadId: threadId === undefined ? null : ThreadId.make(threadId),
    session,
  };
}

/** One page's service calls. The host route fixes their scope, and disposal ends them all. */
export function createNativeServiceSession(input: {
  readonly pluginId: string;
  readonly scope: NativePageController["scope"];
  readonly container: () => ClientServiceContainer | undefined;
  readonly isCurrent: () => boolean;
}) {
  const lifetime = new AbortController();
  const current = () => !lifetime.signal.aborted && input.isCurrent();
  let lease:
    | {
        readonly container: ClientServiceContainer;
        readonly owner: ClientServiceOwner;
        readonly release: () => void;
      }
    | undefined;

  const service: NativePageController["service"] = async (localId, definition, value, options) => {
    const caller = options?.signal;
    if (!current() || caller?.aborted) return refused("cancelled");
    if (lease === undefined) {
      const container = input.container();
      if (container === undefined) return refused("unavailable");
      // Pages of one installation share providers, so the container itself stands for the session.
      const owner = routeOwner(input.scope, container);
      if (owner === null) return refused("invalid-scope");
      lease = { container, owner, release: container.retain(owner) };
    }
    const { container, owner } = lease;
    const request = new AbortController();
    const abort = () => request.abort();
    lifetime.signal.addEventListener("abort", abort, { once: true });
    caller?.addEventListener("abort", abort, { once: true });
    try {
      const result = await invokeClientService(
        container,
        {
          owner,
          pluginId: input.pluginId,
          principal: { sessionId: "native-client" },
          signal: request.signal,
        },
        localId,
        definition,
        value,
      );
      return current() ? result : refused("cancelled");
    } finally {
      lifetime.signal.removeEventListener("abort", abort);
      caller?.removeEventListener("abort", abort);
    }
  };

  return {
    service,
    dispose() {
      lifetime.abort();
      lease?.release();
      lease = undefined;
    },
  };
}
