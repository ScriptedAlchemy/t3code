import type { PluginCapabilityServices } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import {
  createViewPreferenceStore,
  latestTextSaver,
  type ViewPreferenceSnapshot,
} from "@t3tools/client-runtime/pluginRuntime/viewPreferences";
import { useMemo, useSyncExternalStore } from "react";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";
import { t3Platform } from "../../platform/native.ts";

const FILE = "plugin-view-preferences.json";
const SAVE_DELAY_MS = 250;

/**
 * Each plugin's saved view choices on this device, apart per environment and plugin, in a
 * documents file: the plugin's page keeps no storage of its own, and the cache may be purged.
 */
export const viewPreferenceStore = createViewPreferenceStore({
  load: async () => (await t3Platform().readDocumentFile(FILE)) ?? null,
  // A plugin may save as the user types, so the file is written once typing pauses, one write at
  // a time so an older write never lands last. A failed write leaves the choices in memory; the
  // next save writes the whole file again.
  save: latestTextSaver((text) => t3Platform().writeDocumentFile(FILE, text), SAVE_DELAY_MS),
});

clearWhenEnvironmentRemoved(async (environmentId) => {
  await viewPreferenceStore.ready;
  viewPreferenceStore.eraseEnvironment(environmentId);
});

/**
 * The saved choices of a host view's admitted plugins in an environment, and the store their page
 * saves through. Only the plugins the mount admits are read; the views capability admits the writes.
 */
export function useViewPreferences(
  environmentId: string | null,
  admitted: ReadonlyArray<{ readonly pluginId: string }>,
): {
  readonly snapshot: ViewPreferenceSnapshot;
  readonly services: PluginCapabilityServices;
} {
  const pluginIds = admitted.map(({ pluginId }) => pluginId).sort();
  const json = useSyncExternalStore(viewPreferenceStore.subscribe, () =>
    environmentId === null
      ? "{}"
      : JSON.stringify(viewPreferenceStore.snapshot(environmentId, pluginIds)),
  );
  return useMemo(
    () => ({
      snapshot: JSON.parse(json) as ViewPreferenceSnapshot,
      services: { views: { preferences: viewPreferenceStore } },
    }),
    [json],
  );
}
