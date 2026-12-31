// settingsSection.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { SettingsSectionAction, SettingsSectionBody } from "./protocol.ts";

/**
 * Whether a section's data offers `action`, as web's control draws it: a plugin's website only for
 * a plugin that cannot run here, and trying again only for a failed start the connection may retry.
 * Plugin code shares the page with the control, so nothing outside these is ever accepted.
 */
export function sectionOffers(
  body: SettingsSectionBody | null | undefined,
  action: SettingsSectionAction,
): boolean {
  if (body?._tag !== "plugins-startup") return false;
  const plugin = body.plugins.find((entry) => entry.pluginId === action.pluginId);
  if (plugin === undefined) return false;
  switch (action._tag) {
    case "retryPlugin":
      return body.canRetry && plugin.startup?.status === "failed" && plugin.startup.canRetry;
    case "openPluginWebsite":
      return (
        plugin.hasHomepage &&
        !plugin.available &&
        (plugin.startup === null || plugin.startup.status === "failed")
      );
  }
}

export type SectionActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "forbidden" | "failed" };

/**
 * Whether the client does an action the host already checked against the data it sent: only if
 * its data as it is now still offers it. Access and plugin state are read again when the action
 * arrives, since either may have changed after the page last heard.
 */
export function admitSectionAction(
  readNow: () => SettingsSectionBody | null,
  action: SettingsSectionAction,
): boolean {
  return sectionOffers(readNow(), action);
}
