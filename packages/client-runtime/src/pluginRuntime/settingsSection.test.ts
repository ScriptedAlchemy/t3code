import { describe, expect, it } from "@rstest/core";

import { PLUGIN_RUNTIME_HOSTED_KINDS } from "./protocol.ts";
import {
  SETTINGS_SECTION_KINDS,
  SETTINGS_SECTIONS,
  settingsSectionComposition,
  settingsSectionSupport,
} from "./settingsSection.ts";

const root = new URL("../../../../", import.meta.url);

/** Every source file under `dir`, relative to the repository root. */
async function sources(dir: string): Promise<ReadonlyArray<{ file: string; text: string }>> {
  const { readFile, readdir } = await import("node:fs/promises");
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

/** Each section id web's settings pages render, as catalog keys, with the files that render it. */
async function webSections(): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const sections = new Map<string, Set<string>>();
  const add = (id: string, file: string) =>
    sections.set(id, (sections.get(id) ?? new Set()).add(file));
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
        add(found.literal, file);
        continue;
      }
      const expression = `${file.split("/").at(-1)}:${found.expression}`;
      const named = WEB_ID_EXPRESSIONS[expression];
      expect(named, `${file}: ${expression}`).toBeDefined();
      for (const id of named ?? []) add(id, file);
    }
  }
  return sections;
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

/** The web source files a route reaches through relative imports. */
function reachable(start: string, files: ReadonlyMap<string, string>): ReadonlySet<string> {
  const seen = new Set<string>();
  const pending = [start];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const dir = file.slice(0, file.lastIndexOf("/"));
    for (const match of (files.get(file) ?? "").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
      const parts = `${dir}/${match[1]}`.split("/");
      const resolved: string[] = [];
      for (const part of parts)
        if (part === "..") resolved.pop();
        else if (part !== ".") resolved.push(part);
      const base = resolved.join("/").replace(/\.tsx?$/, "");
      const next = [`${base}.tsx`, `${base}.ts`, `${base}/index.ts`].find((candidate) =>
        files.has(candidate),
      );
      if (next) pending.push(next);
    }
  }
  return seen;
}

describe("settings section placement", () => {
  it("names every section web renders, and only those", async () => {
    const web = await webSections();
    expect([...web.keys()].filter((id) => !(id in SETTINGS_SECTIONS)).sort()).toEqual([]);
    expect(Object.keys(SETTINGS_SECTIONS).filter((id) => !web.has(id))).toEqual([]);
  });

  it.each([
    ["mobile", "apps/mobile/src"],
    ["nitro", "apps/mobile-nitro/src"],
  ] as const)("shows in %s exactly the sections it claims", async (app, dir) => {
    const wrapped = await appSectionIds(dir);
    const shown = Object.entries(SETTINGS_SECTIONS)
      .filter(([, entry]) => !("webless" in entry) && entry[app] !== "pending")
      .map(([id]) => id);
    expect([...wrapped].sort()).toEqual(shown.sort());
  });

  it("claims each section kind only as far as both apps support it", () => {
    const support = settingsSectionSupport(SETTINGS_SECTIONS);
    const hosted = (kind: string) =>
      (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind);
    expect({
      contribution: hosted("view.contribution:settings.section"),
      decorator: hosted("view.decorator:settings.section"),
      replacement: hosted("view.replacement:settings.section"),
    }).toEqual({
      contribution: support.contribution,
      decorator: support.composition,
      replacement: support.composition,
    });
    expect(SETTINGS_SECTION_KINDS.length).toBeGreaterThan(0);
  });

  it("leaves out only sections that web renders on a page bound to the device", async () => {
    const web = await sources("apps/web/src");
    const files = new Map(web.map(({ file, text }) => [file, text]));
    const sentence = files.get("apps/web/src/components/settings/SettingsScopeSentence.tsx")!;
    const deviceOnly = new Set(
      [
        .../SETTINGS_DEVICE_ONLY_PATHS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/
          .exec(sentence)![1]!
          .matchAll(/"([^"]+)"/g),
      ].map((match) => match[1]!),
    );
    const sections = await webSections();
    for (const [id, entry] of Object.entries(SETTINGS_SECTIONS)) {
      if (!("webless" in entry)) continue;
      expect(deviceOnly.has(entry.webless), `${id}: ${entry.webless}`).toBe(true);
      const route = `apps/web/src/routes/_chat.settings.${entry.webless.slice("/settings/".length)}.tsx`;
      expect(files.has(route), route).toBe(true);
      const reached = reachable(route, files);
      expect(
        [...(sections.get(id) ?? [])].some((file) => reached.has(file)),
        `${id} renders from ${route}`,
      ).toBe(true);
    }
  });
});

describe("settings section composition", () => {
  const page = (top: number | null, reserved: number, height = 200) => ({ top, reserved, height });

  it("shows the section above the views until the page has made room for it", () => {
    expect(settingsSectionComposition(null, 80)).toEqual({ mode: "flow" });
    expect(settingsSectionComposition(page(0, 0), null)).toEqual({ mode: "flow" });
    // Still sized for an older measurement.
    expect(settingsSectionComposition(page(40, 60), 80)).toEqual({ mode: "flow" });
  });

  it("lays the section over its slot, before, after and between the views", () => {
    expect(settingsSectionComposition(page(0, 80), 80)).toEqual({
      mode: "overlay",
      height: 200,
      sectionTop: 0,
    });
    expect(settingsSectionComposition(page(120, 80), 80)).toEqual({
      mode: "overlay",
      height: 200,
      sectionTop: 120,
    });
    // Views both before and after the section keep their order around it.
    expect(settingsSectionComposition(page(48, 80, 176), 80)).toEqual({
      mode: "overlay",
      height: 176,
      sectionTop: 48,
    });
  });

  it("hides the section a replacement leaves out", () => {
    expect(settingsSectionComposition(page(null, 80), 80)).toEqual({ mode: "hidden" });
  });
});
