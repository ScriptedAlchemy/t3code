#!/usr/bin/env node
// Rebrands this checkout as Pink Code before a release build; the source keeps upstream's names
// so upstream merges stay clean. `--translations` needs installed dependencies. To undo, run
// `git restore .` and delete the new apps/desktop/resources/linux/*pinkcode.metainfo.xml.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const flags = new Set(process.argv.slice(2));
const git = (...args) =>
  NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1e8 });
const file = (relative) => NodePath.join(root, relative);
const read = (relative) => NodeFS.readFileSync(file(relative), "utf8");

if (!flags.has("--force") && git("status", "--porcelain", "--untracked-files=no").trim()) {
  console.error(
    "Commit or stash your changes first: this rewrites files in place (--force skips).",
  );
  process.exit(1);
}

// Strings that other code or saved data matches on, services T3 Tools runs, and the
// attribution to upstream. T3 Connect and T3 Chat are also left alone: no rule matches them.
const KEEP = [
  /\[T3 Code:/g,
  /T3 Code \(Alpha\)/g,
  /legacy: "T3 Code \(Dev\)"/g,
  /Written by T3 Code/g,
  /T3 Code for GitHub/g,
  /CODEX_CLIENT_NAME = "T3 Code"/g,
  /originator === "T3 Code"/g,
  /clientInfo: \{[^}]*\}/g,
  /based on the T3 Code source code/g,
];
const RENAMES = [
  [/T3-Code/g, "Pink-Code"],
  [/T3 Code/g, "Pink Code"],
  [/\bT3's\b/g, "Pink Code's"],
  [/\bT3 (?=(?:CLI|Desktop|MCP|Server|UI)\b|(?!extends\b)[a-z]{2,})/g, "Pink Code "],
  [/\bthrough T3(?=["'.])/g, "through Pink Code"],
  [/T3%20Code/g, "Pink%20Code"],
  [/com\.t3tools\.T3Code/g, "io.github.naftpink.PinkCode"],
];

// Translations put the bare name anywhere in a sentence, and hold nothing but prose.
const CATALOG_RENAMES = [
  ...RENAMES,
  [/(?<![A-Za-z0-9])T3-(?!Connect|Chat|Tools)/g, "Pink-Code-"],
  [/(?<![A-Za-z0-9])T3(?![A-Za-z0-9-])(?! ?(?:Connect|Chat|Tools))/g, "Pink Code"],
];

function rename(text, renames = RENAMES) {
  const kept = [];
  let result = text;
  for (const pattern of KEEP) {
    result = result.replace(pattern, (match) => `\u0000${kept.push(match) - 1}\u0000`);
  }
  for (const [pattern, replacement] of renames) result = result.replace(pattern, replacement);
  return result.replace(/\u0000(\d+)\u0000/g, (_, index) => kept[Number(index)]);
}

// Edits that a general rule cannot make. A missing target fails the build, so an
// upstream refactor cannot silently publish upstream's identity.
const DMG_MARK = [
  /<svg x="32" y="23"[\s\S]*?<\/svg>/,
  (match) =>
    `<svg x="32" y="23" width="14" height="18" viewBox="0 0 39 53" fill="${/fill="([^"]+)"/.exec(match)[1]}"><path d="M0 0H21A18 18 0 0 1 21 36H12V53H0ZM12 11V25H21A7 7 0 0 0 21 11Z"/></svg>`,
];
const EDITS = {
  "scripts/build-desktop-artifact.ts": [
    [
      'const DESKTOP_APP_ID = "com.t3tools.t3code";',
      'const DESKTOP_APP_ID = "io.github.naftpink.pinkcode";',
    ],
    // The package name picks the Windows install and updater folders.
    ['name: "t3code",', 'name: "pinkcode",'],
    [
      /description:\s*"T3 Code is an open-source desktop app[^"]*",/,
      'description:\n      "Pink Code is a desktop app for coding agents. An unofficial fork based on the T3 Code source code, not affiliated with T3 Tools, Inc.",',
    ],
    ['homepage: "https://t3.codes",', 'homepage: "https://github.com/naftpink/t3code",'],
    ['author: "T3 Tools",', 'author: "naftpink",'],
    ["T3 Tools <hello@t3.codes>", "naftpink <naftpink@users.noreply.github.com>"],
    ['StartupWMClass: "com.t3tools.T3Code"', 'StartupWMClass: "io.github.naftpink.PinkCode"'],
    [/com\.t3tools\.t3code\.metainfo\.xml/g, "io.github.naftpink.pinkcode.metainfo.xml"],
  ],
  "apps/desktop/src/app/DesktopEnvironment.ts": [
    [
      '"com.t3tools.t3code.dev" : "com.t3tools.t3code"',
      '"io.github.naftpink.pinkcode.dev" : "io.github.naftpink.pinkcode"',
    ],
  ],
  "apps/server/src/provider/CodexAuthCallbackPage.ts": [
    ["<strong>T3</strong> Code", "<strong>Pink</strong> Code"],
  ],
  "apps/web/src/components/sidebar/SidebarChrome.tsx": [
    ['<T3Wordmark aria-label="T3"', "<T3Wordmark aria-hidden"],
    ['{"Code"}', '{"Pink Code"}'],
  ],
  "apps/desktop/resources/dmg/dmg-background-latest.svg": [DMG_MARK],
  "apps/desktop/resources/dmg/dmg-background-nightly.svg": [DMG_MARK],
};

for (const [relative, edits] of Object.entries(EDITS)) {
  let text = read(relative);
  for (const [target, replacement] of edits) {
    const found = typeof target === "string" ? text.includes(target) : text.search(target) !== -1;
    if (!found) throw new Error(`branding: ${relative} no longer contains ${target}`);
    text =
      typeof target === "string"
        ? text.replaceAll(target, replacement)
        : text.replace(target, replacement);
  }
  NodeFS.writeFileSync(file(relative), text);
}

const SCOPE = [
  "apps/web",
  "apps/desktop",
  "apps/server",
  "apps/discord-bridge",
  "packages",
  "scripts",
  "native",
];
const SKIP = [
  /(^|\/)(fixtures|__snapshots__|translations|schema)\//,
  // The install scripts are fetched from the source branch, so they are branded there.
  /^scripts\/install\.(sh|ps1)$/,
  // Text that models read stays as upstream wrote it; changing it needs the evals.
  /^apps\/server\/src\/(mcp|orchestration-v2\/Adapters)\//,
  /^packages\/pstack\//,
  /(orchestrationInstructions|runtimeInstructions|textGenerationPrompts|messageProvenance|CodexDeveloperInstructions|triagePrompt|mcpExtensionSource|orchestrationV2|orchestratorMcp|RestartBackgroundNote|RestartContinuation|ContextHandoffDelivery|ContextHandoffService)(\.test)?\.ts$/,
];
const TEXT = /\.(c|m)?(t|j)sx?$|\.(json|html|css|svg|xml|plist|nsh|rs|qml|py|sh|yml|yaml|desktop)$/;

const catalogs = flags.has("--translations") ? readCatalogs() : [];

for (const relative of git("ls-files", "-z", "--", ...SCOPE).split("\0")) {
  if (!TEXT.test(relative) || SKIP.some((pattern) => pattern.test(relative))) continue;
  if (!NodeFS.existsSync(file(relative))) continue;
  const text = read(relative);
  const renamed = rename(text);
  if (renamed !== text) NodeFS.writeFileSync(file(relative), renamed);
}

NodeFS.cpSync(file("branding/overlay"), root, { recursive: true });

// Catalog keys are hashes of the English text, so renamed strings get new keys.
// Regenerate them, then move each old translation to its string's new key.
function readCatalogs() {
  return ["apps/web", "apps/desktop"].map((app) => {
    const directory = `${app}/src/i18n/translations`;
    const locales = Object.fromEntries(
      NodeFS.readdirSync(file(directory)).map((name) => [
        name,
        JSON.parse(read(`${directory}/${name}`)),
      ]),
    );
    return { app, directory, locales };
  });
}

const renameValue = (value, renames) => JSON.parse(rename(JSON.stringify(value), renames));

for (const { app, directory, locales } of catalogs) {
  NodeChildProcess.execSync("vp run i18n:generate", { cwd: file(app), stdio: "inherit" });
  const english = locales["en.json"];
  const nextEnglish = JSON.parse(read(`${directory}/en.json`));
  for (const [name, previous] of Object.entries(locales)) {
    if (name === "en.json") continue;
    const moved = new Map(
      Object.keys(english)
        .filter((key) => key in previous)
        .map((key) => [JSON.stringify(renameValue(english[key])), previous[key]]),
    );
    const next = JSON.parse(read(`${directory}/${name}`));
    for (const key of Object.keys(next)) {
      const translation = previous[key] ?? moved.get(JSON.stringify(nextEnglish[key]));
      if (translation !== undefined) next[key] = renameValue(translation, CATALOG_RENAMES);
    }
    NodeFS.writeFileSync(file(`${directory}/${name}`), `${JSON.stringify(next, null, 2)}\n`);
  }
}

console.log("branding: applied Pink Code.");
