import { describe, expect, it } from "@rstest/core";

import { PLUGIN_RUNTIME_HOSTED_KINDS } from "./protocol.ts";
import {
  SETTINGS_SECTION_KINDS,
  SETTINGS_SECTIONS,
  settingsSectionLayout,
  settingsSectionSlot,
} from "./settingsSection.ts";

/** Every source file under `dir`, relative to the repository root. */
async function sources(dir: string): Promise<ReadonlyArray<{ file: string; text: string }>> {
  const { readFile, readdir } = await import("node:fs/promises");
  const root = new URL("../../../../", import.meta.url);
  const entries = await readdir(new URL(dir, root), { recursive: true });
  const files = entries.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
  return Promise.all(
    files.map(async (file) => ({
      file: `${dir}/${file}`,
      text: await readFile(new URL(`${dir}/${file}`, root), "utf8"),
    })),
  );
}

/** Web ids written as expressions, by file and expression, with the ids or families they stand for. */
const WEB_ID_EXPRESSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "AccessSettingsSection.tsx:ACCESS_SETTINGS_SECTION_ID": ["access-settings"],
  "AccessClientsSettings.tsx:ALL_CLIENTS_SECTION_ID": ["all-clients"],
  "KeybindingsSettings.tsx:`keybindings-${group.id}`": ["keybindings-*"],
  'ArchivedThreadsPanel.tsx:searchableSetting("archive").id': ["archive"],
  'ArchivedThreadsPanel.tsx:isLoadingArchive ? undefined : searchableSetting("archive").id': [
    "archive",
  ],
  'IssueTrackerSettings.tsx:searchableSetting("issue-trackers").id': ["issue-trackers"],
  'SourceControlSettings.tsx:searchableSetting("source-control").id': ["source-control"],
  'SourceControlSettings.tsx:hasVersionControlSystems ? undefined : searchableSetting("source-control").id':
    ["source-control"],
  // The skeleton takes the id of the section it stands in for.
  "SourceControlSettings.tsx:id": ["source-control"],
  // One list option of a plugin.
  "PluginSettingsForm.tsx:sectionId": ["plugin-option-*"],
  "LoadBalancingSettings.tsx:id": ["load-balancing"],
  "PullRequestRoutingSettings.tsx:id": ["pull-request-routing"],
  // Passes through the id of each folded section, read at its call sites.
  "FoldedSettingsSection.tsx:id": [],
  "settingsLayout.tsx:sectionProps.id": [],
  // The environment's servers and each project's.
  "ToolsSettingsPanel.tsx:sectionId": ["mcp-servers", "project-mcp-servers-*"],
};

/** A tag's `id` or `sectionId`: a string, or the expression in its braces. */
function attributeValue(
  attributes: string,
): { readonly literal?: string; readonly expression?: string } | null {
  const start = /\b(?:id|sectionId)=/.exec(attributes);
  if (!start) return null;
  const rest = attributes.slice(start.index + start[0].length);
  if (rest.startsWith('"')) return { literal: rest.slice(1, rest.indexOf('"', 1)) };
  let depth = 0;
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "{") depth++;
    else if (rest[index] === "}" && --depth === 0)
      return { expression: rest.slice(1, index).trim() };
  }
  return null;
}

/** The section ids web's settings pages render, as catalog keys. */
async function webSectionIds(): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const { file, text } of await sources("apps/web/src/components/settings")) {
    const attributes = [
      ...[...text.matchAll(/<SettingsSection\b([\s\S]*?)>/g)].map((match) => match[1]!),
      ...[...text.matchAll(/<SettingsSectionViews\b([\s\S]*?)>/g)].map((match) => match[1]!),
      ...[...text.matchAll(/<FoldedSettingsSection\b([\s\S]*?)>/g)].map((match) => match[1]!),
    ];
    for (const attributes_ of attributes) {
      const found = attributeValue(attributes_);
      if (!found) continue;
      if (found.literal !== undefined) {
        ids.add(found.literal);
        continue;
      }
      const expression = `${file.split("/").at(-1)}:${found.expression}`;
      const named = WEB_ID_EXPRESSIONS[expression];
      expect(named, `${file}: ${expression}`).toBeDefined();
      for (const id of named ?? []) ids.add(id);
    }
  }
  return ids;
}

/** The section ids an app wraps, as catalog keys. */
async function appSectionIds(dir: string): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  for (const { text } of await sources(dir)) {
    for (const match of text.matchAll(/sectionId=(?:"([^"]+)"|\{`([^`$]*)\$\{)/g))
      ids.add(match[1] ?? `${match[2]}*`);
  }
  return ids;
}

describe("settings section placement", () => {
  it("names a placement on each client for every section web renders", async () => {
    const web = await webSectionIds();
    expect([...web].filter((id) => !(id in SETTINGS_SECTIONS)).sort()).toEqual([]);
    expect(Object.keys(SETTINGS_SECTIONS).filter((id) => !web.has(id))).toEqual([]);
  });

  it.each([
    ["mobile", "apps/mobile/src"],
    ["nitro", "apps/mobile-nitro/src"],
  ] as const)("wraps exactly the sections %s places", async (app, dir) => {
    const wrapped = await appSectionIds(dir);
    const placed = Object.entries(SETTINGS_SECTIONS)
      .filter(([, placement]) => placement[app] === "placed")
      .map(([id]) => id);
    expect([...wrapped].sort()).toEqual(placed.sort());
  });

  it("claims the section kinds on mobile only once no section is pending", () => {
    const pending = Object.values(SETTINGS_SECTIONS).some(
      ({ mobile, nitro }) => mobile === "pending" || nitro === "pending",
    );
    const claimed = SETTINGS_SECTION_KINDS.map((kind) =>
      (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind),
    );
    expect(claimed).toEqual(SETTINGS_SECTION_KINDS.map(() => !pending));
  });
});

describe("settings section layout", () => {
  it("places the section where the views put it", () => {
    expect(settingsSectionSlot(null, 40)).toBe("absent");
    expect(settingsSectionSlot(0, 40)).toBe("start");
    expect(settingsSectionSlot(40, 40)).toBe("end");
    expect(settingsSectionSlot(12, 40)).toBe("middle");
    // No page yet, or views that keep the section first: the section, then their strip.
    expect(settingsSectionLayout(null)).toEqual({ showSection: true, stripFirst: false });
    expect(settingsSectionLayout("start")).toEqual({ showSection: true, stripFirst: false });
    // A decorator that renders before the section puts the strip first.
    expect(settingsSectionLayout("end")).toEqual({ showSection: true, stripFirst: true });
    expect(settingsSectionLayout("middle")).toEqual({ showSection: true, stripFirst: false });
    // A replacement that leaves the section out hides it.
    expect(settingsSectionLayout("absent")).toEqual({ showSection: false, stripFirst: false });
  });
});
