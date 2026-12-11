import type { BuiltInUsageProviderKind, UsageProviderKind } from "@t3tools/contracts";

export const BUILT_IN_USAGE_PROVIDER_ORDER: readonly BuiltInUsageProviderKind[] = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
];

export function orderUsageProviders(providers: Iterable<UsageProviderKind>): UsageProviderKind[] {
  const remaining = new Set(providers);
  const builtIn = BUILT_IN_USAGE_PROVIDER_ORDER.filter((provider) => remaining.delete(provider));
  return [...builtIn, ...Array.from(remaining).sort()];
}

export function usageProviderColor(
  provider: UsageProviderKind,
  colors: Readonly<Partial<Record<UsageProviderKind, string>>>,
): string {
  const known = colors[provider];
  if (known !== undefined) return known;
  const palette = ["#b477db", "#c17a32", "#408d92", "#b3617d", "#708c3d", "#587dc1"];
  let hash = 0;
  for (const character of provider) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length]!;
}
