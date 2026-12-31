// A section the runtime page draws acts only through the client, from data that may be stale, and
// plugin code in the page can ask for anything. The host checks each ask against the data it sent,
// the client against its data when the ask arrives (settingsSectionRules.ts), and both clients
// build that data with pluginsStartupBody; access, the plugin and the page are modeled.
import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";

import { pluginsStartupBody } from "../pluginCatalog/startup.ts";
import type { SettingsSectionAction, SettingsSectionBody } from "./protocol.ts";
import {
  admitSectionAction,
  closeSectionPrompt,
  newSectionPromptGate,
  openSectionPrompt,
  sectionOffers,
} from "./settingsSectionRules.ts";

const CATALOG: PluginCatalog = {
  registries: [],
  plugins: [],
  restartRequired: false,
  canRollback: { provider: false, feature: false },
  overridden: { provider: false, feature: false },
};

/** The connection may start plugins again. */
let mayRetry = true;
/** The plugin's start as the server reports it now; null once it is gone or never selected. */
let status: "failed" | "starting" | null = "failed";
/** Whether the server can start this plugin again, or only a restart can. */
let pluginMayRetry = true;
/** What the host last sent the page; the client may not have sent the latest yet. */
let sent: SettingsSectionBody | null = null;
/** An ask the host passed on, which the client has not handled yet. */
let passed: SettingsSectionAction | null = null;
/** A start the client asked the server for without the right, or for a plugin it cannot retry. */
let wrongRetry = false;
/** The client's own question for this page load, and the ask it is about. */
const gate = newSectionPromptGate();
let asked: SettingsSectionAction | null = null;
let questionsOpen = 0;
let declined = false;
/** The client asked again about an ask its user turned down. */
let askedAfterDecline = false;

/** The section's data as both clients read it now, from the server's report and access. */
const now = (): SettingsSectionBody | null =>
  status === null
    ? null
    : pluginsStartupBody({
        featurePlugins: [
          {
            pluginId: "p",
            releaseId: "one",
            hostApiVersion: "1",
            available: false,
            startup: { status, phase: "load", canRetry: pluginMayRetry },
            operations: [],
          },
        ],
        catalog: CATALOG,
        canRetry: mayRetry,
      });

export const accessRevoked = () => {
  mayRetry = false;
};
export const accessGranted = () => {
  mayRetry = true;
};
export const pluginStarts = () => {
  if (status !== null) status = "starting";
};
export const pluginFails = () => {
  if (status !== null) status = "failed";
};
export const pluginRemoved = () => {
  status = null;
};
export const pluginSelected = () => {
  if (status === null) status = "failed";
};
export const pluginNeedsRestart = () => {
  pluginMayRetry = false;
};
export const pluginMayStartAgain = () => {
  pluginMayRetry = true;
};

/** The client reads its data and sends it; it can fall behind any number of changes. */
export const clientSends = () => {
  sent = now();
};

/** The page, or plugin code in it, asks to start the plugin again. The host checks what it sent. */
export const pageAsksRetry = () => {
  if (passed !== null) return;
  const action: SettingsSectionAction = { _tag: "retryPlugin", pluginId: "p" };
  if (!sectionOffers(sent, action)) return;
  passed = action;
};

/** The client takes the ask the host passed on: it checks its data now, then asks its user. */
export const clientHandles = () => {
  if (passed === null) return;
  const action = passed;
  passed = null;
  if (!admitSectionAction(now, action)) return;
  if (!openSectionPrompt(gate, action)) return;
  if (declined) askedAfterDecline = true;
  questionsOpen += 1;
  asked = action;
};

/** The user agrees, possibly long after: the client checks its data again before it acts. */
export const userAgrees = () => {
  if (asked === null) return;
  const action = asked;
  asked = null;
  questionsOpen -= 1;
  closeSectionPrompt(gate, action, true);
  if (!admitSectionAction(now, action)) return;
  if (!mayRetry || status !== "failed" || !pluginMayRetry) wrongRetry = true;
};

export const userDeclines = () => {
  if (asked === null) return;
  closeSectionPrompt(gate, asked, false);
  asked = null;
  questionsOpen -= 1;
  declined = true;
};

/** The server starts the plugin only for a connection that may, after a failed start it can retry. */
export const retriesOnlyWithAccessAndAfterAFailure = () => !wrongRetry;
/** One question at a time, whatever the page repeats. */
export const asksOneQuestionAtATime = () => questionsOpen <= 1;
/** A turned-down ask is not asked again while the page shows. */
export const neverAsksAgainAfterDecline = () => !askedAfterDecline;
