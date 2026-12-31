import {
  writeViewPreference,
  type ViewPreferenceValues,
} from "@t3tools/client-runtime/pluginRuntime/viewPreferences";
import type { UiViewPreferences, UiViewPreferencesSource } from "@t3tools/plugin-api/ui";

const storageKey = (environmentId: string, pluginId: string) =>
  `t3code.viewPreferences.v1:${JSON.stringify([environmentId, pluginId])}`;

function read(store: Pick<Storage, "getItem">, key: string): ViewPreferenceValues {
  try {
    const parsed: unknown = JSON.parse(store.getItem(key) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as ViewPreferenceValues)
      : {};
  } catch {
    return {};
  }
}

/**
 * Each plugin's saved view choices in this browser, apart per environment and plugin, with the
 * limits mobile hosts keep. A view outside an environment keeps none.
 */
export function createLocalViewPreferences(
  store: Pick<Storage, "getItem" | "setItem" | "removeItem">,
): UiViewPreferencesSource {
  const byKey = new Map<string, UiViewPreferences>();
  return (pluginId, scope) => {
    const environmentId = scope.environmentId;
    if (!environmentId) return undefined;
    const key = storageKey(environmentId, pluginId);
    const known = byKey.get(key);
    if (known) return known;
    const preferences: UiViewPreferences = {
      get: (name) => read(store, key)[name],
      set: (name, value) => {
        const next = writeViewPreference(read(store, key), name, value);
        if (next === null) return;
        try {
          if (Object.keys(next).length === 0) store.removeItem(key);
          else store.setItem(key, JSON.stringify(next));
        } catch {
          // The browser refused to save; the choice still applies until the page closes.
        }
      },
    };
    byKey.set(key, preferences);
    return preferences;
  };
}

/** This browser's saved view choices, shared by every host view on the page. */
export const localViewPreferences: UiViewPreferencesSource =
  typeof localStorage === "undefined" ? () => undefined : createLocalViewPreferences(localStorage);
