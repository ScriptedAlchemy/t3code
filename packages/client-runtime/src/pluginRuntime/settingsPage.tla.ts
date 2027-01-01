// Two settings pages on a phone, one on the environment and one on a project. What the client lets
// through, saves, reads and tells each page is settingsPageRules.ts and featureScopeRules.ts, which
// the runtime host and the shared handlers call. The grant, the server and other clients are modeled.
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";

import { ownsFeatureScope } from "./featureScopeRules.ts";
import {
  type SettingWrite,
  type SettingsPageOwner,
  finishSettingsWrite,
  opensOwnPluginPage,
  settingsPageMayWrite,
  settingsPageValues,
  startSettingsWrite,
} from "./settingsPageRules.ts";

const PAGE = "t3/notes/preferences";
const limit: PluginSettingField = {
  id: "limit",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- a model's field, never shown
  label: "Limit",
  kind: "number",
  default: 0,
  scopes: ["environment", "project"],
};
const accepts = (_field: PluginSettingField, value: unknown): value is number =>
  typeof value === "number";
const pages: ReadonlyArray<SettingsPageOwner> = [
  { contributionId: PAGE, scope: { projectId: null }, fields: [limit], writable: true },
  { contributionId: PAGE, scope: { projectId: "p" }, fields: [limit], writable: true },
];
const ENV_KEY = JSON.stringify([PAGE, "limit", null]);
const PROJECT_KEY = JSON.stringify([PAGE, "limit", "p"]);

let granted = true;
let saved: Record<string, number> = {};
/** What each page shows for the field: environment page, then project page. */
let shown = [0, 0];
/** The write the client is saving: the page, what it asked for and the patch it sends. */
let pending: {
  page: number;
  asked: number | null;
  started: SettingWrite;
  field: PluginSettingField;
} | null = null;
let writtenWithoutGrant = false;
let confirmedButNotKept = false;
let environmentChangedByProjectPage = false;
let readOutsideScope = false;
let openedAnotherPlugin = false;

/** What the page should show: its project's value, else the environment's, else the default. */
function applies(page: number) {
  if (page === 1 && Object.hasOwn(saved, PROJECT_KEY)) return saved[PROJECT_KEY]!;
  if (Object.hasOwn(saved, ENV_KEY)) return saved[ENV_KEY]!;
  return 0;
}

/** The host pushes what now applies to every open page after any save. */
function refresh() {
  shown = [0, 1].map(
    (page) => settingsPageValues(pages[page]!, saved, accepts).limit!.value as number,
  );
}

function ask(page: number, value: number | null) {
  if (pending !== null) return;
  if (!settingsPageMayWrite(pages[page]!, "limit")) return;
  const started = startSettingsWrite(pages[page]!, "limit", value, granted, accepts);
  if (!started.ok) return;
  if (!granted) writtenWithoutGrant = true;
  pending = { page, asked: value, started: started.write, field: started.field };
}

export function revoke() {
  granted = false;
}

export function setOnEnvironmentPage() {
  ask(0, 1);
}

export function setOnProjectPage() {
  ask(1, 2);
}

export function resetOnProjectPage() {
  ask(1, null);
}

export function otherClientSavesEnvironment() {
  if (Object.hasOwn(saved, ENV_KEY)) return;
  saved = { ...saved, [ENV_KEY]: 3 };
  refresh();
}

function answer(kept: boolean) {
  if (pending === null) return;
  const { page, asked, started, field } = pending;
  pending = null;
  if (kept) {
    const before = saved[ENV_KEY];
    const next = { ...saved };
    for (const [key, value] of Object.entries(started.patch.extensionSettings))
      if (value === null) delete next[key];
      else next[key] = value as number;
    saved = next;
    if (page === 1 && saved[ENV_KEY] !== before) environmentChangedByProjectPage = true;
  }
  const result = finishSettingsWrite(pages[page]!, { field, write: started }, saved, accepts);
  if (result.ok) {
    if (saved[started.key] !== (asked ?? undefined)) confirmedButNotKept = true;
    shown[page] = result.setting.value as number;
  }
  if (kept) refresh();
}

export function serverKeeps() {
  answer(true);
}

export function serverDrops() {
  answer(false);
}

/** The feature owner each page's reads are bound to: its environment, and its project if any. */
const owner = (page: number) => ({
  environmentId: "env",
  projectId: pages[page]!.scope.projectId,
  threadId: null,
});

export function environmentPageReadsAProject() {
  const scope = { type: "project" as const, environmentId: "env", projectId: "p" };
  if (ownsFeatureScope(owner(0), scope)) readOutsideScope = true;
}

export function projectPageReadsAThread() {
  const scope = { environmentId: "env", projectId: "p", threadId: "t" };
  if (ownsFeatureScope(owner(1), scope)) readOutsideScope = true;
}

export function projectPageReadsAnotherProject() {
  const scope = { type: "project" as const, environmentId: "env", projectId: "q" };
  if (ownsFeatureScope(owner(1), scope)) readOutsideScope = true;
}

/** Plugin IDs hold slashes, so `t3/notes/sub` is another plugin whose IDs start like this one's. */
export function pageOpensAnotherPluginsPage() {
  if (opensOwnPluginPage(PAGE, "t3/notes/sub/board")) openedAnotherPlugin = true;
}

export const noWriteWithoutGrant = () => !writtenWithoutGrant;
export const everyConfirmedWriteWasKept = () => !confirmedButNotKept;
export const projectPageLeavesTheEnvironment = () => !environmentChangedByProjectPage;
export const noReadOutsideThePagesScope = () => !readOutsideScope;
export const opensOnlyItsOwnPluginsPages = () => !openedAnotherPlugin;
export const pagesShowWhatApplies = () =>
  pending !== null || (shown[0] === applies(0) && shown[1] === applies(1));
