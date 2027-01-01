import type { FeatureNativeInputDeclaration } from "@t3tools/plugin-api/feature-release";
import type { FeatureInstallation } from "@t3tools/plugin-api/installation";

export const NATIVE_INPUT_ACCESS_FILE = "native-input-access.json";

type InstalledRelease = FeatureInstallation["selection"]["plugins"][number]["release"];

/** What a release declares about controlling native windows. Undefined for every other plugin. */
export const nativeInputOf = (
  release: InstalledRelease,
): FeatureNativeInputDeclaration | undefined =>
  "operations" in release ? release.nativeInput : undefined;

/** What the user sees a native input plugin called: the title of the preview it declares. */
export function nativeInputTitle(release: InstalledRelease): string | undefined {
  const declared = nativeInputOf(release);
  if (declared === undefined || !("previews" in release)) return undefined;
  return release.previews?.find((preview) => preview.localId === declared.preview)?.title;
}

// Superseding a provider's own Computer Use takes a plugin that can show the agent a window.
const observes = (release: InstalledRelease) =>
  "operations" in release &&
  release.tools?.some(
    (tool) => tool.access === "read" && tool.resultMedia === "preview-observation",
  ) === true;

/**
 * Whether native input is there to use: "installed" while any enabled plugin declares it, and
 * "unavailable" while one that declares it could not be read. Pass `pluginId` to ask about one.
 */
export function nativeInputSelection(
  installation: FeatureInstallation | undefined,
  pluginId?: string,
) {
  const declaring = (installation?.selection.plugins ?? []).filter(
    ({ release }) =>
      nativeInputOf(release) !== undefined &&
      (pluginId === undefined || release.pluginId === pluginId),
  );
  if (declaring.some(({ enabled, release }) => enabled && observes(release)))
    return "installed" as const;
  return installation?.unavailable.some((entry) =>
    declaring.some(({ release }) => release.pluginId === entry.pluginId),
  )
    ? ("unavailable" as const)
    : undefined;
}

const computerUseSkills = new Set(["computer-use", "computer-use:computer-use"]);

/** Turning a provider's Computer Use skill off in Agent Tools also turns native input off for that project. */
export const isComputerUseSkill = (name: string) => computerUseSkills.has(name.toLowerCase());
