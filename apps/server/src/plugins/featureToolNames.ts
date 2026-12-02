import { stableId } from "./DomainPlanner.ts";

/** One host-owned naming rule shared by runtime admission and model-choice fixtures. */
export const toolName = (pluginId: string, localId: string) => {
  const key = stableId(pluginId, localId).slice("feature-".length, "feature-".length + 16);
  return `t3_plugin_${key}_${localId}`;
};
