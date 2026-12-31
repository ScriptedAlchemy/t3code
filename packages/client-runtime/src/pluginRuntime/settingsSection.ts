import { isPluginRuntimeKind, type PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";
import {
  PLUGIN_RUNTIME_HOSTED_KINDS,
  type PluginRuntimeHostedKind,
  type SettingsSectionMount,
  type SettingsSectionSlot,
} from "./protocol.ts";

/** Every view kind of web's settings sections, hosted on mobile or not. */
const SECTION_KINDS = [
  "view.contribution:settings.section",
  "view.decorator:settings.section",
  "view.replacement:settings.section",
] as const;

const hosted = (kind: string): kind is PluginRuntimeHostedKind =>
  (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind);

/** The section kinds the runtime hosts on mobile, as the parity table claims them. */
export const SETTINGS_SECTION_KINDS = SECTION_KINDS.filter(
  (kind): kind is Extract<(typeof SECTION_KINDS)[number], PluginRuntimeHostedKind> => hosted(kind),
);

/** The listed views a settings section shows, through the hosted-kind check every host uses. */
export function settingsSectionViews(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): ReadonlyArray<PluginRuntimeContribution> {
  return SETTINGS_SECTION_KINDS.length === 0
    ? []
    : contributions.filter((contribution) =>
        isPluginRuntimeKind(contribution, ...SETTINGS_SECTION_KINDS),
      );
}

/**
 * How one app shows a web settings section. `placed`: the native section is wrapped in
 * `SettingsSectionViews` under web's id. `contributions`: the app has no native control for it, so
 * a screen that covers the same ground shows the section's contributions alone, and nothing can
 * decorate or replace a control that is not there. `pending`: not shown yet.
 */
export type SettingsSectionAppPlacement = "placed" | "contributions" | "pending";

/**
 * Each web settings section, by id. A `webless` section sits on a web page bound to the device
 * (`SETTINGS_DEVICE_ONLY_PATHS`), where web's section binds no owner and so shows no plugin views;
 * it names that page. A trailing `*` names a family of ids.
 */
export type SettingsSectionEntry =
  | { readonly webless: `/settings/${string}` }
  | { readonly mobile: SettingsSectionAppPlacement; readonly nitro: SettingsSectionAppPlacement };

const placed = { mobile: "placed", nitro: "placed" } as const;
const contributions = { mobile: "contributions", nitro: "contributions" } as const;

export const SETTINGS_SECTIONS: { readonly [sectionId: string]: SettingsSectionEntry } = {
  "access-settings": { webless: "/settings/access" },
  "agent-mcp-servers": placed,
  "all-clients": { webless: "/settings/access" },
  archive: placed,
  "browser-agent-access": placed,
  "connect-devices": { webless: "/settings/access" },
  // Agent device access: shown with the agent's other access, beside the preview browser.
  devices: contributions,
  diffs: { webless: "/settings/diffs" },
  "follow-ups": { webless: "/settings/chat" },
  "issue-trackers": placed,
  // Each group's contributions, on the keyboard page; neither app edits keybindings.
  "keybindings-*": contributions,
  // apps/mobile has no plan mode switch; Nitro's is a device preference, not this section.
  "legacy-features": contributions,
  legal: { webless: "/settings/about" },
  "load-balancing": { webless: "/settings/connections" },
  "mcp-failures": placed,
  "mcp-servers": placed,
  "model-evaluations": placed,
  "opening-threads": { webless: "/settings/chat" },
  "peekaboo-access": contributions,
  "plugin-accounts": contributions,
  "plugin-composer-editor": contributions,
  "plugin-intelligence": placed,
  "plugin-model-roles": placed,
  "plugin-models": placed,
  "plugin-option-*": placed,
  "plugin-options": placed,
  "plugin-places": contributions,
  "plugin-screens": placed,
  "plugin-sources": placed,
  "plugin-tool-approvals": contributions,
  plugins: placed,
  "plugins-available": placed,
  "plugins-startup": contributions,
  privacy: { webless: "/settings/general" },
  "project-actions": contributions,
  "project-mcp-servers-*": placed,
  "project-overview": placed,
  "project-repositories": placed,
  "project-worktree-layout": contributions,
  "pull-request-routing": { webless: "/settings/connections" },
  "pull-requests": { webless: "/settings/diffs" },
  // Nitro has no read aloud; its Voice page shows the section's contributions.
  "read-aloud-section": { mobile: "placed", nitro: "contributions" },
  "remembered-tool-approvals": placed,
  "side-threads": { webless: "/settings/chat" },
  "snap-shot": { webless: "/settings/snap-shot" },
  snooze: contributions,
  "source-control": placed,
  "storage-artifacts": contributions,
  "storage-cleanup": contributions,
  "storage-cleanup-last-run": contributions,
  "storage-database": placed,
  "storage-worktrees": contributions,
  "telemetry-export": contributions,
  "worktree-branches": placed,
  "worktree-creation": placed,
};

/**
 * Which section kinds the catalog supports on both mobile clients. Contributions need every section
 * web scopes to be shown; decorators and replacements need its native section in both apps.
 */
export function settingsSectionSupport(sections: typeof SETTINGS_SECTIONS): {
  readonly contribution: boolean;
  readonly composition: boolean;
} {
  const apps = Object.values(sections).flatMap((entry) =>
    "webless" in entry ? [] : [entry.mobile, entry.nitro],
  );
  return {
    contribution: apps.every((placement) => placement !== "pending"),
    composition: apps.every((placement) => placement === "placed"),
  };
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
    // The page renders no decorator or replacement the parity table does not claim.
    contributionsOnly: !hosted("view.decorator:settings.section"),
    ...(input.feature ? { feature: input.feature } : {}),
  };
}

/**
 * How a native client composes its section with the page of the section's views. The page keeps a
 * slot where the section goes, as tall as the section it was told, and reports the slot's offset,
 * or null when a replacement leaves the section out. Until the page has reserved the section's
 * measured height, the section shows above a page that holds only the views' own content.
 */
export function settingsSectionComposition(
  page: SettingsSectionSlot | null,
  sectionHeight: number | null,
):
  | { readonly mode: "flow" }
  | { readonly mode: "hidden" }
  | { readonly mode: "overlay"; readonly height: number; readonly sectionTop: number } {
  if (page === null) return { mode: "flow" };
  if (page.top === null) return { mode: "hidden" };
  if (sectionHeight === null || page.reserved !== sectionHeight) return { mode: "flow" };
  return {
    mode: "overlay",
    height: Math.max(page.height, page.top + sectionHeight),
    sectionTop: page.top,
  };
}
