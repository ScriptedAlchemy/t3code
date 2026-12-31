// A section the runtime page draws acts only through the client, from data that may be stale, and
// plugin code in the page can ask for anything. The host checks each ask against the data it sent,
// the client against its data when the ask arrives (settingsSectionRules.ts); access, the plugin
// and the page are modeled.
import type { SettingsSectionAction, SettingsSectionBody } from "./protocol.ts";
import {
  admitSectionAction,
  closeSectionPrompt,
  newSectionPromptGate,
  openSectionPrompt,
  sectionOffers,
} from "./settingsSectionRules.ts";

/** The connection may start plugins again. */
let mayRetry = true;
/** The plugin's start as the server reports it now; null once it is gone or never selected. */
let status: "failed" | "starting" | null = "failed";
/** What the host last sent the page; the client may not have sent the latest yet. */
let sent: SettingsSectionBody | null = null;
/** An ask the host passed on, which the client has not handled yet. */
let passed: SettingsSectionAction | null = null;
/** A start the client asked the server for without the right, or for a plugin not failed. */
let wrongRetry = false;
/** The client's own question for this page load, and the ask it is about. */
const gate = newSectionPromptGate();
let asked: SettingsSectionAction | null = null;
let questionsOpen = 0;
let declined = false;
/** The client asked again about an ask its user turned down. */
let askedAfterDecline = false;

const now = (): SettingsSectionBody | null =>
  status === null
    ? null
    : {
        _tag: "plugins-startup",
        plugins: [
          {
            pluginId: "p",
            releaseId: "one",
            title: null,
            available: false,
            startup: { status, canRetry: true },
            hasHomepage: false,
          },
        ],
        canRetry: mayRetry,
      };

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
  if (!mayRetry || status !== "failed") wrongRetry = true;
};

export const userDeclines = () => {
  if (asked === null) return;
  closeSectionPrompt(gate, asked, false);
  asked = null;
  questionsOpen -= 1;
  declined = true;
};

/** The server starts the plugin only for a connection that may, and only after a failed start. */
export const retriesOnlyWithAccessAndAfterAFailure = () => !wrongRetry;
/** One question at a time, whatever the page repeats. */
export const asksOneQuestionAtATime = () => questionsOpen <= 1;
/** A turned-down ask is not asked again while the page shows. */
export const neverAsksAgainAfterDecline = () => !askedAfterDecline;
