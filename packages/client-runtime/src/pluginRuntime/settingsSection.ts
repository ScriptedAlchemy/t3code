import { isPluginRuntimeKind, type PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";
import type {
  PluginRuntimeHostedKind,
  SettingsSectionMount,
  SettingsSectionSlot,
} from "./protocol.ts";

/** The view kinds a settings section hosts. */
export const SETTINGS_SECTION_KINDS = [
  "view.contribution:settings.section",
  "view.decorator:settings.section",
  "view.replacement:settings.section",
] as const satisfies ReadonlyArray<PluginRuntimeHostedKind>;

/** The listed views a settings section shows, through the hosted-kind check every host uses. */
export function settingsSectionViews(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): ReadonlyArray<PluginRuntimeContribution> {
  return contributions.filter((contribution) =>
    isPluginRuntimeKind(contribution, ...SETTINGS_SECTION_KINDS),
  );
}

/**
 * Where each client shows web's settings sections. `placed`: wrapped in `SettingsSectionViews` under
 * web's id. `absent`: the app lacks the feature. `webless`: web's page is bound to the device, so it
 * shows no plugin views there either. A trailing `*` names a family of ids.
 */
type SectionPlacement =
  | "placed"
  | "pending"
  | { readonly absent: string }
  | { readonly webless: string };

export const SETTINGS_SECTIONS: {
  readonly [sectionId: string]: {
    readonly mobile: SectionPlacement;
    readonly nitro: SectionPlacement;
  };
} = {
  "access-settings": webless("Access"),
  "agent-mcp-servers": { mobile: "placed", nitro: "placed" },
  "all-clients": webless("Access"),
  archive: { mobile: "placed", nitro: "placed" },
  "browser-agent-access": { mobile: "placed", nitro: "placed" },
  "connect-devices": webless("Access"),
  devices: both("agent device access in Settings → Integrations"),
  diffs: webless("Diffs"),
  "follow-ups": webless("Chat"),
  "issue-trackers": { mobile: "placed", nitro: "placed" },
  "keybindings-*": both("editing keybinding groups; both list fixed shortcuts only"),
  "legacy-features": {
    mobile: { absent: "the plan mode switch in Settings" },
    // Web binds this section to the Labs page's environment; Nitro's switch is a device preference.
    nitro: { absent: "an environment-scoped Labs page; plan mode is a device preference" },
  },
  legal: webless("About"),
  "load-balancing": webless("Connections"),
  "mcp-failures": both("a Needs attention list; a failing server shows on its own row"),
  "mcp-servers": { mobile: "placed", nitro: "placed" },
  "model-evaluations": { mobile: "placed", nitro: "placed" },
  "opening-threads": webless("Chat"),
  "peekaboo-access": both("Peekaboo, which controls a Mac"),
  "plugin-accounts": both("a plugin's Accounts list; accounts live in Providers"),
  "plugin-composer-editor": both("choosing a plugin composer editor"),
  "plugin-intelligence": { mobile: "placed", nitro: "placed" },
  "plugin-model-roles": { mobile: "placed", nitro: "placed" },
  "plugin-models": { mobile: "placed", nitro: "placed" },
  "plugin-option-*": { mobile: "placed", nitro: "placed" },
  "plugin-options": { mobile: "placed", nitro: "placed" },
  "plugin-places": both("listing where a plugin's views appear"),
  "plugin-screens": { mobile: "placed", nitro: "placed" },
  "plugin-sources": { mobile: "placed", nitro: "placed" },
  "plugin-tool-approvals": both("a plugin's always allowed tools on its own page"),
  plugins: { mobile: "placed", nitro: "placed" },
  "plugins-available": { mobile: "placed", nitro: "placed" },
  "plugins-startup": both("the list of plugins that failed to start"),
  privacy: webless("General"),
  "project-actions": both("editing project actions"),
  "project-mcp-servers-*": both("per-project server lists; project servers share one list"),
  "project-overview": { mobile: "placed", nitro: "placed" },
  "project-repositories": { mobile: "placed", nitro: "placed" },
  "project-worktree-layout": both("choosing a project's worktree layout"),
  "pull-request-routing": webless("Connections"),
  "pull-requests": webless("Diffs"),
  "read-aloud-section": { mobile: "placed", nitro: { absent: "read aloud" } },
  "remembered-tool-approvals": { mobile: "placed", nitro: "placed" },
  "side-threads": webless("Chat"),
  "snap-shot": webless("SnapShot"),
  snooze: both("editing snooze presets in Settings"),
  "source-control": { mobile: "placed", nitro: "placed" },
  "storage-artifacts": both("storage cleanup"),
  "storage-cleanup": both("storage cleanup"),
  "storage-cleanup-last-run": both("storage cleanup"),
  "storage-database": { mobile: "placed", nitro: "placed" },
  "storage-worktrees": both("storage cleanup"),
  "telemetry-export": both("OpenTelemetry export"),
  "worktree-branches": { mobile: "placed", nitro: "placed" },
  "worktree-creation": { mobile: "placed", nitro: "placed" },
};

function webless(page: string) {
  const reason = { webless: `web's ${page} page is bound to the device` } as const;
  return { mobile: reason, nitro: reason } as const;
}

function both(feature: string) {
  return { mobile: { absent: feature }, nitro: { absent: feature } } as const;
}

/** What a client mounts for the plugin views of one settings section, as web's section binds them. */
export function settingsSectionMount(input: {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly sectionId: string;
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
  readonly feature?: FeatureBridgeContext | undefined;
}): SettingsSectionMount {
  return {
    surface: "view",
    view: "settings.section",
    scope: { environmentId: input.environmentId, projectId: input.projectId },
    data: { sectionId: input.sectionId },
    admitted: input.admitted,
    ...(input.feature ? { feature: input.feature } : {}),
  };
}

/**
 * Where the host's section sits among the views' content, from the slot that stands in for it in
 * the page: null when no view rendered it, else its offset and the content's height in pixels.
 */
export function settingsSectionSlot(
  slotTop: number | null,
  contentHeight: number,
): SettingsSectionSlot {
  if (slotTop === null) return "absent";
  if (slotTop <= 0) return "start";
  if (slotTop >= contentHeight) return "end";
  return "middle";
}

/**
 * How a native client lays out a section and the strip of its views. The section shows unless a
 * replacement left it out. The strip goes after it, as web renders contributions, unless the views
 * put all their content before it. A section between two parts of the views keeps the strip after
 * it, since one page cannot be split around native content.
 */
export function settingsSectionLayout(slot: SettingsSectionSlot | null): {
  readonly showSection: boolean;
  readonly stripFirst: boolean;
} {
  return { showSection: slot !== "absent", stripFirst: slot === "end" };
}
