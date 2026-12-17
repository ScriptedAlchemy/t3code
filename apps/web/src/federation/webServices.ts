import { createClientServiceContainer } from "@t3tools/client-runtime/client-feature-services";

export type {
  ClientServiceOwner as WebServiceOwner,
  ClientServicePlanEntry as WebServicePlanEntry,
  ClientServicePlan as WebServicePlan,
  ScopedClientServices as ScopedWebServices,
  ClientServiceContainer as WebServiceContainer,
} from "@t3tools/client-runtime/client-feature-services";

export const createWebServiceContainer = (
  input: Omit<Parameters<typeof createClientServiceContainer>[0], "target">,
) => createClientServiceContainer({ ...input, target: "web" });
