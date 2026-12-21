import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { invokeFeatureOperation } from "@t3tools/client-runtime/rpc/feature-operations";
import {
  environmentConnectionAtom,
  provideAtomRuntime,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope, EnvironmentId } from "@t3tools/contracts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type { NativePageController } from "@t3tools/plugin-api/native";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "../state/atom-registry";
import { serverEnvironment } from "../state/server";
import { environmentSession, sessionHasScope } from "../state/session";
import { createNativeServerReadSession } from "./serverReadSession";

export function bindNativeServerRead(
  scope: NativePageController["scope"],
  identity: FeaturePluginIdentity,
  isCurrent: () => boolean,
) {
  const environmentId = scope.environmentId ? EnvironmentId.make(scope.environmentId) : null;
  if (environmentId === null || !scope.projectId)
    return {
      read: async () => ({ ok: false, code: "invalid-scope", retryable: false }) as const,
      dispose: () => {},
    };
  const connection = environmentConnectionAtom(connectionAtomRuntime, environmentId);
  // The live catalog, not the connect-time snapshot, so a same-session release change cancels reads.
  const config = serverEnvironment.configValueAtom(environmentId);
  const permission = environmentSession.sessionStateAtom(environmentId);
  // Mount once per active route: the first tap must see the host's grant, not an unmounted atom.
  const unmount = [
    appAtomRegistry.mount(connection),
    appAtomRegistry.mount(config),
    appAtomRegistry.mount(permission),
  ];
  const lease = createNativeServerReadSession(scope, identity, isCurrent, {
    snapshot: () => {
      const active = AsyncResult.getOrElse(appAtomRegistry.get(connection), () => null);
      const grant = appAtomRegistry.get(permission);
      return {
        session: active?.[0].phase === "connected" ? Option.getOrNull(active[1]) : null,
        config: appAtomRegistry.get(config),
        canRead: !grant.waiting && sessionHasScope(grant, AuthOrchestrationReadScope),
      };
    },
    subscribe: (listener) => {
      const unsubs = [
        appAtomRegistry.subscribe(connection, listener),
        appAtomRegistry.subscribe(config, listener),
        appAtomRegistry.subscribe(permission, listener),
      ];
      return () => {
        for (const unsubscribe of unsubs) unsubscribe();
      };
    },
    async invoke(owner, operation, input, binding) {
      const result = await Effect.runPromiseExit(
        EnvironmentRegistry.EnvironmentRegistry.pipe(
          Effect.flatMap((registry) =>
            registry.run(
              environmentId,
              invokeFeatureOperation(owner, operation, input, {
                scope: binding.scope,
                requestId: uuidv4(),
                expectedSession: binding.session,
                expectedGeneration: binding.generation,
              }),
            ),
          ),
          provideAtomRuntime(appAtomRegistry, connectionAtomRuntime),
        ),
        { signal: binding.signal },
      );
      return Exit.isSuccess(result)
        ? result.value
        : { ok: false, code: "unavailable", retryable: true };
    },
  });
  let disposed = false;
  return {
    read: lease.read,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      lease.dispose();
      for (const cleanup of unmount) cleanup();
    },
  };
}
