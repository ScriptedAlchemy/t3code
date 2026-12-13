import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { createWebServiceContainer, type WebServiceContainer } from "./webServices";

const emptyComposition = createComposerUiRegistry({ format: 1, plugins: [] });
const emptyServices = createWebServiceContainer({
  definitions: [],
  loaded: new Set(),
  implementations: new Map(),
  releaseIds: new Map(),
});
let composition = emptyComposition;
let services = emptyServices;
interface ProjectWorkerExecutionEvidence {
  readonly includeArchived: boolean;
}
let projectEvidencePanels = new Map<number, ProjectWorkerExecutionEvidence>();

export function getUiComposition() {
  return composition;
}

export function getWebServiceContainer(): WebServiceContainer {
  return services;
}

export function readProjectWorkerExecutionEvidence(instanceId: number) {
  return projectEvidencePanels.get(instanceId);
}

export function installUiComposition(
  registry: ReturnType<typeof createComposerUiRegistry>,
  container: WebServiceContainer = emptyServices,
  evidencePanels: ReadonlyMap<number, ProjectWorkerExecutionEvidence> = new Map(),
) {
  const previous = composition;
  const previousServices = services;
  composition = registry;
  services = container;
  projectEvidencePanels = new Map(evidencePanels);
  if (previous !== emptyComposition) previous.dispose();
  if (previousServices !== emptyServices) void previousServices.dispose();
  return () => {
    if (composition === registry) {
      composition = emptyComposition;
      projectEvidencePanels.clear();
    }
    if (services === container) services = emptyServices;
    registry.dispose();
    if (container !== emptyServices) void container.dispose();
  };
}
