import type { FeatureInstallation } from "@t3tools/plugin-api/installation";

export const PEEKABOO_PLUGIN_ID = "t3/peekaboo";
export const PEEKABOO_ACCESS_FILE = "peekaboo-access.json";

export function peekabooSelection(installation: FeatureInstallation | undefined) {
  if (installation?.unavailable.some((entry) => entry.pluginId === PEEKABOO_PLUGIN_ID))
    return "unavailable" as const;
  return installation?.selection.plugins.some(
    ({ enabled, release }) =>
      enabled &&
      release.pluginId === PEEKABOO_PLUGIN_ID &&
      "operations" in release &&
      release.tools?.some(
        (tool) => tool.access === "read" && tool.resultMedia === "preview-observation",
      ),
  )
    ? ("installed" as const)
    : undefined;
}

const computerUseSkills = new Set(["computer-use", "computer-use:computer-use"]);

/** Turning this skill off in Agent Tools also turns Peekaboo off for that project. */
export const isComputerUseSkill = (name: string) => computerUseSkills.has(name.toLowerCase());
