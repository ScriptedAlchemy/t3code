import { msg } from "gt-i18n";

import type { SettingsSectionAction } from "../pluginRuntime/protocol.ts";

/**
 * The question a native client asks before doing what a plugin settings page asked about a plugin
 * that needs attention. The website question shows the address the client will open, which it read
 * from the catalog itself.
 */
export function pluginStartupQuestion(
  action: SettingsSectionAction,
  plugin: string,
  website: string | null,
) {
  switch (action._tag) {
    case "retryPlugin":
      return {
        title: msg`Start ${{ plugin }} again?`,
        message: msg("This environment tries to start the plugin again."),
        url: null,
        confirm: msg("Try again"),
      };
    case "openPluginWebsite":
      return website === null
        ? null
        : {
            title: msg`Open the website of ${{ plugin }}?`,
            message: website,
            confirm: msg("Open"),
          };
    default:
      return null;
  }
}
