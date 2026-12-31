import type { PluginRuntimeHandlers } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  createViewPreferenceStore,
  viewPreferenceSaver,
  type ViewPreferenceSnapshot,
} from "@t3tools/client-runtime/pluginRuntime/viewPreferences";
import { useMemo, useSyncExternalStore } from "react";

import { clearWhenEnvironmentRemoved } from "../../connection/environmentOwnedData.ts";
import { t3Platform } from "../../platform/native.ts";

const FILE = "plugin-view-preferences.json";
const SAVE_DELAY_MS = 250;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Each plugin's saved view choices on this device, apart per environment and plugin, in a
 * documents file: the plugin's page keeps no storage of its own, and the cache may be purged.
 */
export const viewPreferenceStore = createViewPreferenceStore({
  load: async () => (await t3Platform().readDocumentFile(FILE)) ?? null,
  // A plugin may save as the user types, so the file is written once typing pauses. A failed
  // write leaves the choices in memory; the next save writes the whole file again.
  save: (text) => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void t3Platform()
        .writeDocumentFile(FILE, text)
        .catch(() => undefined);
    }, SAVE_DELAY_MS);
  },
});

clearWhenEnvironmentRemoved(async (environmentId) => {
  await viewPreferenceStore.ready;
  viewPreferenceStore.eraseEnvironment(environmentId);
});

/**
 * The saved choices of a host view's admitted plugins in an environment, and the handler their
 * page saves through. Only the plugins the mount admits are read or written.
 */
export function useViewPreferences(
  environmentId: string | null,
  admitted: ReadonlyArray<{ readonly pluginId: string }>,
): {
  readonly snapshot: ViewPreferenceSnapshot;
  readonly handlers: Pick<PluginRuntimeHandlers, "view.setPreference">;
} {
  const pluginIds = admitted.map(({ pluginId }) => pluginId).sort();
  const key = JSON.stringify([environmentId, pluginIds]);
  const json = useSyncExternalStore(viewPreferenceStore.subscribe, () =>
    environmentId === null
      ? "{}"
      : JSON.stringify(viewPreferenceStore.snapshot(environmentId, pluginIds)),
  );
  return useMemo(() => {
    const [environment, ids]: [string | null, ReadonlyArray<string>] = JSON.parse(key);
    const snapshot: ViewPreferenceSnapshot = JSON.parse(json);
    return {
      snapshot,
      handlers: {
        "view.setPreference": viewPreferenceSaver(viewPreferenceStore, environment, ids),
      },
    };
  }, [key, json]);
}
