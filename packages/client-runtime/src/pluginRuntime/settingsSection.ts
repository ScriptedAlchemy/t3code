import { admittedRuntimeReleases } from "./admission.ts";
import { isPluginRuntimeKind, type PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";
import {
  PLUGIN_RUNTIME_HOSTED_KINDS,
  type PluginRuntimeHostedKind,
  type SettingsSectionAction,
  type SettingsSectionBody,
  type SettingsSectionMount,
} from "./protocol.ts";
import {
  admitSectionAction,
  closeSectionPrompt,
  openSectionPrompt,
  sectionActionAsks,
  type SectionActionResult,
  type SectionPromptGate,
} from "./settingsSectionRules.ts";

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
 * How one app shows a web section. `placed`: natively, composing with every view kind. `page`: the
 * page draws it with web's control from the app's data, composing the same way, and the app checks
 * and does what it asks. `contributions`: no control, so contributions show alone. `pending`: unshown.
 */
export type SettingsSectionAppPlacement = "placed" | "page" | "contributions" | "pending";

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
const page = { mobile: "page", nitro: "page" } as const;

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
  "peekaboo-access": placed,
  "plugin-accounts": page,
  "plugin-composer-editor": placed,
  "plugin-intelligence": placed,
  "plugin-model-roles": placed,
  "plugin-models": placed,
  "plugin-option-*": placed,
  "plugin-options": placed,
  "plugin-places": page,
  "plugin-screens": placed,
  "plugin-sources": placed,
  "plugin-tool-approvals": placed,
  plugins: placed,
  "plugins-available": placed,
  "plugins-startup": page,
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
  "storage-artifacts": placed,
  "storage-cleanup": placed,
  "storage-cleanup-last-run": placed,
  "storage-database": placed,
  "storage-worktrees": placed,
  "telemetry-export": placed,
  "worktree-branches": placed,
  "worktree-creation": placed,
};

/** The two mobile clients, by the names the catalog keys them. */
export type SettingsSectionApp = "mobile" | "nitro";

/** The catalog entry for a section id, a family such as `plugin-option-*` matching by prefix. */
function settingsSectionEntry(sectionId: string): SettingsSectionEntry | undefined {
  if (Object.hasOwn(SETTINGS_SECTIONS, sectionId)) return SETTINGS_SECTIONS[sectionId];
  const family = Object.keys(SETTINGS_SECTIONS).find(
    (id) => id.endsWith("*") && sectionId.startsWith(id.slice(0, -1)),
  );
  return family === undefined ? undefined : SETTINGS_SECTIONS[family];
}

/** How an app shows a section; a webless or unknown section has no placement. */
function placementOf(app: SettingsSectionApp, sectionId: string) {
  const entry = settingsSectionEntry(sectionId);
  return entry === undefined || "webless" in entry ? undefined : entry[app];
}

/**
 * Whether an app lets decorators and replacements wrap a section: where it draws the section
 * natively, or sends the page the data to draw it with web's control. A section shown as
 * contributions alone has nothing to wrap, so the page renders its contributions and no other view.
 */
export function settingsSectionComposes(
  app: SettingsSectionApp,
  sectionId: string,
  body?: SettingsSectionBody,
): boolean {
  const placement = placementOf(app, sectionId);
  return placement === "placed" || (placement === "page" && body?._tag === sectionId);
}

/** The sections an app shows as contributions alone, each an explicit gate on composition. */
export function settingsSectionGates(app: SettingsSectionApp): ReadonlyArray<string> {
  return Object.entries(SETTINGS_SECTIONS)
    .filter(([, entry]) => !("webless" in entry) && entry[app] === "contributions")
    .map(([id]) => id);
}

/**
 * Whether both apps show every section web scopes, which the parity table's claim on each section
 * kind needs. Composition is then gated per section by `settingsSectionComposes`.
 */
export function settingsSectionSupport(sections: typeof SETTINGS_SECTIONS): boolean {
  return Object.values(sections).every(
    (entry) => "webless" in entry || (entry.mobile !== "pending" && entry.nitro !== "pending"),
  );
}

/** What a client mounts for the plugin views of one settings section, as web's section binds them. */
export function settingsSectionMount(input: {
  readonly app: SettingsSectionApp;
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly sectionId: string;
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
  /** The section's data, for a section the app has the page draw with web's control. */
  readonly body?: SettingsSectionBody | undefined;
  readonly feature?: FeatureBridgeContext | undefined;
}): SettingsSectionMount {
  // Only a section the catalog says the page draws, and only its own data.
  const body =
    placementOf(input.app, input.sectionId) === "page" && input.body?._tag === input.sectionId
      ? input.body
      : undefined;
  return {
    surface: "view",
    view: "settings.section",
    scope: { environmentId: input.environmentId, projectId: input.projectId },
    data: { sectionId: input.sectionId },
    admitted: input.admitted,
    contributionsOnly: !settingsSectionComposes(input.app, input.sectionId, body),
    ...(body ? { body } : {}),
    ...(input.feature ? { feature: input.feature } : {}),
  };
}

/**
 * A client's `settingsSection.act` handler. The host has checked the ask against the data it sent;
 * `readNow` reads the section's data again, access included, so an ask that data no longer offers
 * does nothing. A sensitive ask first waits for the user in the client's own dialog, one at a time,
 * and is checked again after the answer, which can come long after.
 */
export function settingsSectionActHandler(
  readNow: () => SettingsSectionBody | null,
  perform: (action: SettingsSectionAction) => Promise<boolean>,
  confirm: (action: SettingsSectionAction) => Promise<boolean>,
  gate: SectionPromptGate,
) {
  return async ({
    action,
  }: {
    readonly action: SettingsSectionAction;
  }): Promise<SectionActionResult> => {
    if (!admitSectionAction(readNow, action)) return { ok: false, code: "forbidden" };
    if (sectionActionAsks(action)) {
      if (!openSectionPrompt(gate, action)) return { ok: false, code: "busy" };
      let accepted = false;
      try {
        accepted = await confirm(action);
      } finally {
        closeSectionPrompt(gate, action, accepted);
      }
      if (!accepted) return { ok: false, code: "declined" };
      if (!admitSectionAction(readNow, action)) return { ok: false, code: "forbidden" };
    }
    return (await perform(action)) ? { ok: true } : { ok: false, code: "failed" };
  };
}

/** Whether a page-drawn section has anything to draw, as web's control would draw it. */
export function settingsSectionBodyShows(body: SettingsSectionBody | null | undefined): boolean {
  if (!body) return false;
  switch (body._tag) {
    case "plugins-startup":
      return body.plugins.length > 0;
    case "plugin-places":
      return body.panels.length > 0 || body.inComposer;
    case "plugin-accounts":
      return true;
  }
}

/**
 * Where a running plugin shows up in this client outside Settings, for the plugin-places section:
 * the plugin's workspace panels and composer toolbar, only as far as this client hosts those kinds.
 */
export function pluginPlacesBody(input: {
  readonly config: Parameters<typeof admittedRuntimeReleases>[0];
  readonly environmentId: string;
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  readonly pluginId: string;
}): Extract<SettingsSectionBody, { readonly _tag: "plugin-places" }> {
  const admitted = admittedRuntimeReleases(input.config, input.environmentId);
  const own = input.contributions.filter(
    (entry) =>
      entry.pluginId === input.pluginId &&
      admitted.some(
        (release) => release.pluginId === entry.pluginId && release.releaseId === entry.releaseId,
      ),
  );
  return {
    _tag: "plugin-places",
    panels: own
      .filter((entry) => isPluginRuntimeKind(entry, "workspace.panel"))
      .slice(0, 64)
      .map(({ id, title }) => ({ id, title: title.slice(0, 256) })),
    inComposer: own.some((entry) => isPluginRuntimeKind(entry, "toolbar")),
  };
}
