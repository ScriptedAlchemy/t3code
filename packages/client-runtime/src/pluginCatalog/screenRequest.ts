// tla/plugin-screen.tla.ts model-checks this function, so this file imports nothing at runtime.
import type { PluginScreenQuery } from "./screens.ts";

/** What a screen asks for. `source` names the plugin's generation, so a restart asks again. */
export const pluginScreenQuery = (
  screen: PluginScreenQuery["screen"],
  projectId: PluginScreenQuery["projectId"],
  parameters: PluginScreenQuery["parameters"],
  locale: string,
  canShowVisual?: true,
): PluginScreenQuery => ({
  ...(canShowVisual && { canShowVisual }),
  screen: {
    localId: screen.localId,
    operationId: screen.operationId,
    scope: screen.scope,
    source: screen.source,
  },
  projectId,
  parameters,
  locale,
});
