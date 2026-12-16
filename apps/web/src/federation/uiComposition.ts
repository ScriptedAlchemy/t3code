import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useSyncExternalStore } from "react";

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
export interface ProjectWorkerExecutionEvidence {
  readonly includeArchived: boolean;
}
let projectEvidencePanels = new Map<number, ProjectWorkerExecutionEvidence>();

export function getUiComposition() {
  return composition;
}

// The registry's own subscription only reflects changes within one installation.
const compositionListeners = new Set<() => void>();

function subscribeComposition(listener: () => void) {
  compositionListeners.add(listener);
  return () => {
    compositionListeners.delete(listener);
  };
}

export function useUiComposition() {
  return useSyncExternalStore(subscribeComposition, getUiComposition, getUiComposition);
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
  for (const listener of compositionListeners) listener();
  return () => {
    const current = composition === registry;
    if (current) {
      composition = emptyComposition;
      projectEvidencePanels.clear();
    }
    if (services === container) services = emptyServices;
    registry.dispose();
    if (container !== emptyServices) void container.dispose();
    if (current) {
      for (const listener of compositionListeners) listener();
    }
  };
}
