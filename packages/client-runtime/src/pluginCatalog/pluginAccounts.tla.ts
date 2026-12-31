// A provider plugin's accounts section, drawn by the runtime page, opens an account to connect only
// through the client. Access, the plugin's state and its options change while the page shows older
// data, and plugin code in the page can ask for anything; accountsRules.ts builds the data and
// settingsSectionRules.ts checks each ask, at the host and again at the client.
import type { PluginCatalogEntry, PluginSettings } from "@t3tools/contracts/pluginCatalog";

import type { SettingsSectionAction, SettingsSectionBody } from "../pluginRuntime/protocol.ts";
import { admitSectionAction, sectionOffers } from "../pluginRuntime/settingsSectionRules.ts";
import { pluginAccountsState } from "./accountsRules.ts";

/** An account the plugin prepares and no administrator locks. */
const work = { instanceId: "work", name: "work", prepares: true, locked: false };

const options = (rows: number) =>
  ({
    fields: [{ type: "list", key: "vaults" }],
    lists: { vaults: Array.from({ length: rows }, () => ({})) },
  }) as unknown as PluginSettings;

/** This connection may change the plugin's options, which connecting an account needs. */
let mayChange = true;
let enabled = true;
/** The plugin's list option holds a row, so its setup is finished. */
let setUp = false;
let sent: SettingsSectionBody | null = null;
let passed: SettingsSectionAction | null = null;
/** The client opened an account to connect that it could not connect then. */
let wrongOpen = false;

const now = () =>
  pluginAccountsState({
    plugin: {
      pluginId: "p",
      kind: "provider",
      installed: { releaseId: "1", digest: "d", enabled },
      usedBy: [],
      hasSettings: true,
    } as unknown as PluginCatalogEntry,
    addsProvider: false,
    candidates: [work],
    canChange: mayChange,
    settings: options(setUp ? 1 : 0),
    restartRequired: false,
  });

export const accessRevoked = () => {
  mayChange = false;
};
export const accessGranted = () => {
  mayChange = true;
};
export const pluginDisabled = () => {
  enabled = false;
};
export const pluginEnabled = () => {
  enabled = true;
};
export const optionsFinished = () => {
  setUp = true;
};
export const optionsCleared = () => {
  setUp = false;
};

/** The client reads its data and sends it; it can fall behind any number of changes. */
export const clientSends = () => {
  sent = now();
};

/** The page, or plugin code in it, asks to open the account to connect. The host checks it. */
export const pageAsksToConnect = () => {
  if (passed !== null) return;
  const action: SettingsSectionAction = { _tag: "openAccount", instanceId: "work" };
  if (sectionOffers(sent, action)) passed = action;
};

/** The client handles the ask the host passed on, by its data as it is when it arrives. */
export const clientHandles = () => {
  if (passed === null) return;
  const action = passed;
  passed = null;
  if (!admitSectionAction(now, action)) return;
  if (!mayChange || !enabled || !setUp) wrongOpen = true;
};

/** An account opens to connect only while it may be connected: access, a running plugin, setup. */
export const opensOnlyAccountsItMayConnect = () => !wrongOpen;
