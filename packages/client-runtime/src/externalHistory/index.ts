import type { ServerConfig } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";

export const EXTERNAL_HISTORY_PLUGIN_ID = "t3/external-history";
export const EXTERNAL_HISTORY_SCREEN_ID = "search";

/** The user allowed the search, but the plugin that does it now is not running. */
export const externalHistoryNeedsPlugin = (
  config: Pick<ServerConfig, "environment" | "settings"> | null | undefined,
): boolean =>
  config?.settings.externalHistory.enabled === true &&
  config.environment.capabilities.externalHistory !== 1;

export const externalHistoryPluginNotice = msg(
  "External history search is unavailable on this server. Your permission is saved.",
);

export const externalHistoryUpdateNotice = msg(
  "Update T3 Code and the plugin that provides external history search on this server.",
);
