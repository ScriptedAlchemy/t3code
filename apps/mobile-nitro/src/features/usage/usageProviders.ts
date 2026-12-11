import { BUILT_IN_USAGE_PROVIDER_ORDER } from "@t3tools/shared/usageProviders";
import type {
  UsageProviderKind,
  BuiltInUsageProviderKind,
  UsageProviderDescriptor,
} from "@t3tools/contracts";

export const PROVIDER_ORDER = BUILT_IN_USAGE_PROVIDER_ORDER;

export function usageProviderKind(driver: string): BuiltInUsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  return PROVIDER_ORDER.find((kind) => kind === driver) ?? null;
}

const PROVIDER_LABEL: Record<BuiltInUsageProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok Build",
  cursor: "Cursor",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  muse: "Muse Code",
};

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
