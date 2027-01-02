import { describe, expect, it } from "@rstest/core";

import { PLUGIN_RUNTIME_HOSTED_KINDS, type SettingsSectionBody } from "./protocol.ts";
import {
  SETTINGS_SECTION_KINDS,
  SETTINGS_SECTIONS,
  settingsSectionComposes,
  settingsSectionGates,
  settingsSectionMount,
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
  "KeybindingsSettings.tsx:KEYBINDING_ISSUES_ANCHOR_ID": ["keybindings-*"],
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

/** Each `<SettingsSectionViews …>` tag's attributes, read to the `>` that closes it. */
function sectionViewTags(text: string): ReadonlyArray<string> {
  const tags: string[] = [];
  for (const match of text.matchAll(/<SettingsSectionViews\b/g)) {
    let depth = 0;
    for (let index = match.index + match[0].length; index < text.length; index++) {
      const char = text[index];
      if (char === "{") depth++;
      else if (char === "}") depth--;
      else if (char === ">" && depth === 0) {
        tags.push(text.slice(match.index, index));
        break;
      }
    }
  }
  return tags;
}

/** Data for each section an app has the page draw, as a screen sends it. */
const SAMPLE_BODIES: Readonly<Record<string, SettingsSectionBody>> = {
  "plugins-startup": { _tag: "plugins-startup", plugins: [], canRetry: false },
  "plugin-places": { _tag: "plugin-places", panels: [], inComposer: false },
  "plugin-accounts": {
    _tag: "plugin-accounts",
    addsProvider: false,
    active: false,
    canChange: false,
    needsSetup: false,
    restartRequired: false,
    accounts: [],
    connectable: [],
  },
};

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

  it("claims every section kind once both apps show every section web scopes", () => {
    const hosted = (kind: string) =>
      (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind);
    const supported = settingsSectionSupport(SETTINGS_SECTIONS);
    expect({
      contribution: hosted("view.contribution:settings.section"),
      decorator: hosted("view.decorator:settings.section"),
      replacement: hosted("view.replacement:settings.section"),
    }).toEqual({ contribution: supported, decorator: supported, replacement: supported });
    expect(SETTINGS_SECTION_KINDS.length).toBe(supported ? 3 : 0);
  });

  it.each(["mobile", "nitro"] as const)(
    "gates composition per section on %s: only native sections take decorators and replacements",
    (app) => {
      for (const [id, entry] of Object.entries(SETTINGS_SECTIONS)) {
        if ("webless" in entry) continue;
        // A family's members resolve to it, such as one plugin's list option.
        const sectionId = id.endsWith("*") ? `${id.slice(0, -1)}example` : id;
        const mount = settingsSectionMount({
          app,
          environmentId: "env",
          projectId: null,
          sectionId,
          admitted: [],
        });
        expect({ id, contributionsOnly: mount.contributionsOnly }).toEqual({
          id,
          contributionsOnly: entry[app] !== "placed",
        });
        if (entry[app] !== "page") continue;
        // The page draws web's control, and so composes, only once the screen sends the data.
        const body = SAMPLE_BODIES[id];
        expect(body, id).toBeDefined();
        const drawn = settingsSectionMount({
          app,
          environmentId: "env",
          projectId: null,
          sectionId,
          admitted: [],
          body,
        });
        expect({ id, contributionsOnly: drawn.contributionsOnly, body: drawn.body }).toEqual({
          id,
          contributionsOnly: false,
          body,
        });
      }
      // Another section's data never rides along, nor data for a section the app draws itself.
      // A section still gated here, from the catalog, so it stays one as sections gain controls.
      const gated = settingsSectionGates(app).find((id) => !id.endsWith("*"));
      for (const sectionId of ["plugin-options", ...(gated ? [gated] : [])]) {
        const mount = settingsSectionMount({
          app,
          environmentId: "env",
          projectId: null,
          sectionId,
          admitted: [],
          body: SAMPLE_BODIES["plugins-startup"],
        });
        expect(mount.body).toBeUndefined();
      }
      expect(settingsSectionGates(app).every((id) => !settingsSectionComposes(app, id))).toBe(true);
      // Real native sections compose, whatever the gates elsewhere.
      expect(settingsSectionComposes(app, "plugin-options")).toBe(true);
      if (gated) expect(settingsSectionComposes(app, gated)).toBe(false);
      expect(settingsSectionComposes(app, "unknown-section")).toBe(false);
    },
  );

  it.each([
    ["mobile", "apps/mobile/src"],
    ["nitro", "apps/mobile-nitro/src"],
  ] as const)("sends the data of each section %s has the page draw", async (app, dir) => {
    const drawn = Object.entries(SETTINGS_SECTIONS).flatMap(([id, entry]) =>
      !("webless" in entry) && entry[app] === "page" ? [id] : [],
    );
    const tags = (await sources(dir)).flatMap(({ text }) => sectionViewTags(text));
    for (const id of drawn) {
      const wrapping = tags.filter((tag) => tag.includes(`sectionId="${id}"`));
      expect({ id, wraps: wrapping.length > 0 }).toEqual({ id, wraps: true });
      expect({ id, sendsData: wrapping.every((tag) => /\bbody=\{/.test(tag)) }).toEqual({
        id,
        sendsData: true,
      });
    }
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
