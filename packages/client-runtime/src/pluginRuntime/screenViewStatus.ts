import { type M, mSource, msg } from "gt-i18n";

import type { ViewAccess, ViewCondition } from "./screenViewRules.ts";

/** What web and both phones say in place of a live view the environment does not let them run. */
export function viewConditionText(
  condition: Exclude<ViewCondition, "live" | "stopped">,
  about: {
    /** The screen's own title. */
    readonly name: string;
    /** The environment's label. */
    readonly host: string;
    readonly access: Pick<ViewAccess, "grants">;
  },
  resolve: M = mSource,
): string {
  const { name, host } = about;
  switch (condition) {
    case "loading":
      return resolve(msg("Loading…"));
    case "reconnecting":
      return resolve(msg("Reconnecting…"));
    case "starting":
      return resolve(msg("Still starting. It becomes available here when it is ready."));
    case "off":
      return resolve(msg`${{ name }} isn't running on this environment.`);
    case "updated":
      return resolve(msg("Ready. Reload to use it here."));
    case "withdrawn":
      // A session that still has grants only lost the one that reads plugins.
      return about.access.grants === null
        ? resolve(msg`This device's access to ${{ host }} was revoked`)
        : resolve(msg("This connection can't read from this plugin."));
  }
}
