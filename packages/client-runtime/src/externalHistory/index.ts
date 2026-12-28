import { msg } from "gt-i18n";
import type { ServerConfig } from "@t3tools/contracts/server";

export const EXTERNAL_HISTORY_PLUGIN_ID = "t3/external-history";
export const EXTERNAL_HISTORY_SCREEN_ID = "search";

/** The user allowed the search, but the plugin that does it now is not running. */
export const externalHistoryNeedsPlugin = (
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
): boolean =>
  config?.settings.externalHistory.enabled === true &&
  config.environment.capabilities.externalHistory !== 1;

export const externalHistoryPluginNotice = msg(
  "External history search now needs a plugin. Install or enable External history in Settings → Plugins, then restart T3 Code. Your permission is kept.",
);
