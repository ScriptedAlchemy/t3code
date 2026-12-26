import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { invokeFeatureOperation } from "@t3tools/client-runtime/rpc/feature-operations";
import {
  environmentConnectionAtom,
  provideAtomRuntime,
  withEnvironmentRpcPermissions,
} from "@t3tools/client-runtime/state/runtime";
import type { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createEnvironmentSessionAtoms } from "@t3tools/client-runtime/state/session";
import { AuthOrchestrationReadScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import type { NativePageController } from "@t3tools/plugin-api/native";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createNativeServerReadSession } from "./serverReadSession";

export function createNativeServerReadBinding<R, E>(
  connectionAtomRuntime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  appAtomRegistry: AtomRegistry.AtomRegistry,
  serverEnvironment: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "configValueAtom">,
  uuidv4: () => string,
) {
  const environmentSession = createEnvironmentSessionAtoms(connectionAtomRuntime);
  return function bindNativeServerRead(
    scope: NativePageController["scope"],
    identity: FeaturePluginIdentity,
    isCurrent: () => boolean,
  ): { read: NativePageController["readServer"]; dispose: () => void } {
    const environmentId = scope.environmentId ? EnvironmentId.make(scope.environmentId) : null;
    if (environmentId === null || !scope.projectId)
      return {
        read: async () => ({ ok: false, code: "invalid-scope", retryable: false }) as const,
        dispose: () => {},
      };
    const connection = environmentConnectionAtom(connectionAtomRuntime, environmentId);
    // A same-session release change must cancel reads.
    const config = serverEnvironment.configValueAtom(environmentId);
    const permission = environmentSession.sessionStateAtom(environmentId);
    // Keep the grant loaded for the route's first tap.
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
          canRead:
            !grant.waiting &&
            grant._tag === "Success" &&
            sessionGrantsScope(grant.value, AuthOrchestrationReadScope),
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
            withEnvironmentRpcPermissions(connectionAtomRuntime, appAtomRegistry),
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
  };
}
