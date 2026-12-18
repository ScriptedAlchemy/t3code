import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useSyncExternalStore } from "react";

const emptyComposition = createComposerUiRegistry({ format: 1, plugins: [] });
let composition = emptyComposition;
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

export function hasUiComposition() {
  return composition !== emptyComposition;
}

export function useUiComposition() {
  return useSyncExternalStore(subscribeComposition, getUiComposition, getUiComposition);
}

export function installUiComposition(registry: ReturnType<typeof createComposerUiRegistry>) {
  const previous = composition;
  setComposition(registry);
  if (previous !== emptyComposition) previous.dispose();
  return () => {
    if (composition === registry) setComposition(emptyComposition);
    registry.dispose();
  };
}
