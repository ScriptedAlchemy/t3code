import { BUILT_IN_USAGE_PROVIDER_ORDER } from "@t3tools/shared/usageProviders";
import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type UsageProviderKind,
  type BuiltInUsageProviderKind,
  type UsageProviderDescriptor,
} from "@t3tools/contracts";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { providerColors } from "./providerColors";

export const PROVIDER_ORDER = BUILT_IN_USAGE_PROVIDER_ORDER;

export function usageProviderKind(driver: string): BuiltInUsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  return PROVIDER_ORDER.find((kind) => kind === driver) ?? null;
}

const PROVIDER_LABEL: Record<BuiltInUsageProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")] ?? "Grok",
  cursor: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("cursor")] ?? "Grok Build",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  muse: "Muse Code",
};

export function useProviderColors(): Record<BuiltInUsageProviderKind, string> {
  return providerColors(useAppearancePreferences().themeAppearance);
}

export function useUsageMixColors() {
  const { themeAppearance: scheme } = useAppearancePreferences();
  const dark = scheme === "dark";
  return {
    input: dark ? "#737373" : "#848484",
    cacheRead: dark ? "#282828" : "#c0c0c0",
    cacheWrite: dark ? "#949494" : "#6d6d6d",
    output: dark ? "#e6e6e6" : "#3c3c43",
    other: dark ? "#494949" : "#a3a3a3",
    standard: dark ? "#313131" : "#b8b8b8",
    fast: dark ? "#838383" : "#797979",
    ultrafast: dark ? "#e6e6e6" : "#3c3c43",
  };
}

export function usageProviderLabel(
  provider: UsageProviderKind,
  descriptors?: ReadonlyMap<UsageProviderKind, UsageProviderDescriptor>,
): string {
  return (
    (Object.hasOwn(PROVIDER_LABEL, provider)
      ? PROVIDER_LABEL[provider as BuiltInUsageProviderKind]
      : descriptors?.get(provider)?.displayName) ?? provider
  );
}
