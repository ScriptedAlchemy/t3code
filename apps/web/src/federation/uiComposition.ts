import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { createContext, useSyncExternalStore } from "react";

import { createWebServiceContainer, type WebServiceContainer } from "./webServices";

/** Plugins the mounted owner cannot show: a required provider is starting or unavailable. Null while disconnected. */
export const WebServiceAdmission = createContext<ReadonlySet<string> | null>(null);

const emptyComposition = createComposerUiRegistry({ format: 1, plugins: [] });
const emptyServices = createWebServiceContainer([]);
let composition = emptyComposition;
let services = emptyServices;
const listeners = new Set<() => void>();

function setComposition(next: ReturnType<typeof createComposerUiRegistry>) {
  if (composition === next) return;
  composition = next;
  for (const listener of listeners) listener();
}

function subscribeComposition(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getUiComposition() {
  return composition;
}

/** The web services of the installed composition. Replaced and disposed with it. */
export function getWebServiceContainer(): WebServiceContainer {
  return services;
}

export function useWebServiceContainer() {
  return useSyncExternalStore(subscribeComposition, getWebServiceContainer, getWebServiceContainer);
}

function subscribeRegistrySnapshot(listener: () => void) {
  let unsubscribe = composition.subscribe(listener);
  const unsubscribeComposition = subscribeComposition(() => {
    unsubscribe();
    unsubscribe = composition.subscribe(listener);
    listener();
  });
  return () => {
    unsubscribeComposition();
    unsubscribe();
  };
}

export function useUiCompositionValue<Value>(
  select: (snapshot: ReturnType<typeof composition.getSnapshot>) => Value,
) {
  return useSyncExternalStore(
    subscribeRegistrySnapshot,
    () => select(composition.getSnapshot()),
    () => select(emptyComposition.getSnapshot()),
  );
}

export function useUiComposition() {
  return useSyncExternalStore(subscribeComposition, getUiComposition, getUiComposition);
}

export function installUiComposition(
  registry: ReturnType<typeof createComposerUiRegistry>,
  container: WebServiceContainer = emptyServices,
) {
  const previous = composition;
  const previousServices = services;
  services = container;
  setComposition(registry);
  if (previousServices !== emptyServices && previousServices !== container)
    void previousServices.dispose();
  if (previous !== emptyComposition) previous.dispose();
  return () => {
    if (services === container) services = emptyServices;
    if (composition === registry) setComposition(emptyComposition);
    void container.dispose();
    registry.dispose();
  };
}
