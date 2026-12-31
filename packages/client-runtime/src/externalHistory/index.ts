import type { ServerConfig } from "@t3tools/contracts/server";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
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

const EXTERNAL_HISTORY_SETTING = "externalHistory.enabled";

/** What decides the switch: the environment's settings and this connection's write access. */
export interface ExternalHistoryAccess {
  readonly config: Pick<ServerConfig, "managedPolicy"> | null | undefined;
  readonly canWrite: boolean;
}

/**
 * Why this connection may not switch external history, or null when it may. Settings that have not
 * loaded deny it, since their policy is unknown; an organization policy comes before missing access.
 */
export function externalHistoryLock({ config, canWrite }: ExternalHistoryAccess) {
  if (!config) return msg("The environment's settings haven't loaded yet.");
  const policy = config.managedPolicy;
  if (policy && isManagedSettingPath(policy, EXTERNAL_HISTORY_SETTING))
    return msg`Managed by ${{ organization: policy.organization }}.`;
  return canWrite ? null : msg("This connection cannot change environment settings.");
}

/**
 * Sends the switch only if nothing locks it when it is sent. `read` must return the current
 * settings and access, not what the control rendered with, so a revoked policy or grant wins.
 * Resolves null when it sent nothing.
 */
export function saveExternalHistory<R>(
  read: () => ExternalHistoryAccess,
  enabled: boolean,
  send: (patch: ServerSettingsPatch) => Promise<R>,
): Promise<R> | null {
  return externalHistoryLock(read()) === null ? send({ externalHistory: { enabled } }) : null;
}
