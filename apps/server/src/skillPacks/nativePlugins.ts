import { parse } from "smol-toml";

function replacesNative(key: string, prefixes: ReadonlySet<string>) {
  const separator = key.indexOf("@");
  return separator > 0 && prefixes.has(key.slice(0, separator));
}

/** Codex app-server `-c` overrides that switch off matching plugins a config.toml declares. */
export function codexNativePluginOverrideArgs(
  prefixes: ReadonlySet<string>,
  configToml: string,
): ReadonlyArray<string> {
  let plugins: unknown;
  try {
    plugins = parse(configToml).plugins;
  } catch {
    return [];
  }
  if (typeof plugins !== "object" || plugins === null || Array.isArray(plugins)) return [];
  return (
    Object.keys(plugins)
      // Codex splits -c keys on every dot and keeps quotes, so only dot-free keys are addressable.
      .filter((key) => replacesNative(key, prefixes) && !key.includes("."))
      .flatMap((key) => ["-c", `plugins.${key}.enabled=false`])
  );
}

/** Claude flag-settings `enabledPlugins` entries that switch off matching enabled plugins. */
export function claudeNativePluginOverrides(
  prefixes: ReadonlySet<string>,
  enabledPlugins: ReadonlyMap<string, unknown>,
  launchPlugins: Readonly<Record<string, unknown>> = {},
): Record<string, false> | undefined {
  const merged = new Map<string, unknown>([...enabledPlugins, ...Object.entries(launchPlugins)]);
  const keys = [...merged]
    // Claude also enables plugins through version-constrained arrays and objects.
    .filter(([key, enabled]) => enabled !== false && replacesNative(key, prefixes))
    .map(([key]) => key);
  return keys.length === 0 ? undefined : Object.fromEntries(keys.map((key) => [key, false]));
}
