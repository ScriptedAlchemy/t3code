import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  writeViewPreference,
  type ViewPreferenceSnapshot,
} from "@t3tools/client-runtime/pluginRuntime/viewPreferences";
import type { UiViewPreferences, UiViewPreferencesSource } from "@t3tools/plugin-api/ui";

/**
 * A host view's plugins' saved choices on the runtime page. The page has no lasting storage, so
 * each plugin reads what the host sent with the mount and saves through the host, which keeps it
 * per environment and plugin. A save applies at once on the page; a refused one is undone when the
 * host next sends what it kept. A plugin the mount did not admit gets nothing.
 */
export function createBridgedViewPreferences(
  bridge: Pick<PluginRuntimeClient, "request">,
  initial: ViewPreferenceSnapshot,
) {
  let current = initial;
  const byPlugin = new Map<string, UiViewPreferences>();
  const preferencesOf = (pluginId: string): UiViewPreferences => {
    const known = byPlugin.get(pluginId);
    if (known) return known;
    const preferences: UiViewPreferences = {
      get: (key) => current[pluginId]?.[key],
      set: (key, value) => {
        const values = current[pluginId];
        if (values === undefined) return;
        const next = writeViewPreference(values, key, value);
        if (next === null) return;
        current = { ...current, [pluginId]: next };
        void bridge.request("view.setPreference", {
          pluginId,
          key,
          ...(value === undefined ? {} : { value }),
        });
      },
    };
    byPlugin.set(pluginId, preferences);
    return preferences;
  };
  const source: UiViewPreferencesSource = (pluginId) =>
    Object.hasOwn(current, pluginId) ? preferencesOf(pluginId) : undefined;
  return {
    source,
    /** What the host kept, sent after a save or once it read the file. */
    apply(preferences: ViewPreferenceSnapshot) {
      current = preferences;
    },
  };
}
