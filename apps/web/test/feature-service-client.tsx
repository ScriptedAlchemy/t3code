import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useFeatureClient, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../src/connection/runtime";
import { HostFeatureClientProvider } from "../src/federation/featureClient";
import { AppAtomRegistryProvider, appAtomRegistry } from "../src/rpc/atomRegistry";
import { act, render } from "./render";

const environmentId = EnvironmentId.make("environment:web-services");
const connection = environmentConnectionAtom(connectionAtomRuntime, environmentId);
export const setSession = (session: RpcSession | null) =>
  act(() =>
    appAtomRegistry.ensureNode(connection).setInitialValue(
      AsyncResult.success(
        session === null
          ? null
          : [
              {
                phase: "connected",
                desired: true,
                network: "online",
                stage: null,
                attempt: 1,
                generation: 1,
                lastFailure: null,
                retryAt: null,
                refusedRouteIds: [],
              },
              Option.some(session),
            ],
      ),
    ),
  );

export async function mountServiceClient() {
  const clients: FeatureClient[] = [];
  function Probe() {
    clients.push(useFeatureClient());
    return null;
  }
  const mounted = appAtomRegistry.mount(connection);
  const screen = await render(
    <AppAtomRegistryProvider>
      <HostFeatureClientProvider
        pluginId="example/web-services"
        scope={{ environmentId, projectId: "project:services", threadId: "thread:services" }}
      >
        <Probe />
      </HostFeatureClientProvider>
    </AppAtomRegistryProvider>,
    { router: false },
  );
  return {
    client: () => clients.at(-1)!,
    unmount: screen.unmount,
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      mounted();
      appAtomRegistry.ensureNode(connection).setInitialValue(AsyncResult.success(null));
    },
  };
}
