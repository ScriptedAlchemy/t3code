import type { PluginRuntimeHandlers } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  createViewPreferenceStore,
  viewPreferenceSaver,
  type ViewPreferenceSnapshot,
} from "@t3tools/client-runtime/pluginRuntime/viewPreferences";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useSyncExternalStore } from "react";

import { writeFileAtomically } from "../../lib/atomic-file";

const DIRECTORY = "plugins";
const FILE = "view-preferences.json";
const SAVE_DELAY_MS = 250;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

async function preferencesFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, FILE);
}

/**
 * Each plugin's saved view choices on this device, apart per environment and plugin. The plugin's
 * page has no lasting storage of its own (its web view keeps none), so the app keeps them here.
 */
export const viewPreferenceStore = createViewPreferenceStore({
  load: async () => {
    const file = await preferencesFile();
    return file.exists ? await file.text() : null;
  },
  // A plugin may save as the user types, so the file is written once typing pauses.
  save: (text) => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      void preferencesFile()
        .then((file) => writeFileAtomically(file, text))
        .catch((error: unknown) =>
          console.warn("[plugin-view-preferences] could not save view choices", error),
        );
    }, SAVE_DELAY_MS);
  },
});

/** Forgets what plugins saved for an environment removed from this device. */
export async function clearViewPreferencesEnvironment(environmentId: EnvironmentId) {
  await viewPreferenceStore.ready;
  viewPreferenceStore.eraseEnvironment(environmentId);
}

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
