import type { ProviderDriverKind, ProviderInstanceEnvironment } from "@t3tools/contracts";

export const preparationVariable = "T3CODE_PROVIDER_PREPARATION";
export const availablePreparations = Symbol("availablePreparations");

export function preparationMarker(
  environment: ProviderInstanceEnvironment | undefined,
  platform: NodeJS.Platform,
): string | undefined | null {
  let pluginId: string | undefined;
  for (const variable of environment ?? []) {
    const name = platform === "win32" ? variable.name.toUpperCase() : variable.name;
    if (name !== preparationVariable) continue;
    if (
      pluginId !== undefined ||
      variable.sensitive !== false ||
      variable.valueRedacted ||
      typeof variable.value !== "string"
    )
      return null;
    pluginId = variable.value;
  }
  return pluginId;
}

export function selectedPreparation(
  driver: {
    readonly driverKind: ProviderDriverKind;
    readonly [availablePreparations]?: ReadonlySet<string>;
  },
  environment: ProviderInstanceEnvironment | undefined,
  platform: NodeJS.Platform,
) {
  const marker = preparationMarker(environment, platform);
  if (marker == null) return marker;
  return driver[availablePreparations]?.has(marker) ? marker : null;
}
