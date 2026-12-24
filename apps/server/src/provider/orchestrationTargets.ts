import * as Effect from "effect/Effect";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";

export {
  invalidOptionSelections,
  isCapabilityModelVisible,
  providerConstraints,
} from "@t3tools/shared/orchestrationTargets";

export const readOrchestrationProviders = Effect.fn("OrchestrationTargets.readProviders")(
  function* () {
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const [providers, instanceIds] = yield* Effect.all([registry.getProviders, adapters.list()]);
    const capableInstanceIds = new Set(instanceIds);
    return { providers, capableInstanceIds };
  },
);
