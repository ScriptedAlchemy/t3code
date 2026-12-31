// settingsSection.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { SettingsSectionAction, SettingsSectionBody } from "./protocol.ts";

/**
 * Whether a section's data offers `action`, exactly as web's control draws it. Plugin code shares
 * the page with the control, so nothing outside these is ever accepted.
 */
export function sectionOffers(
  body: SettingsSectionBody | null | undefined,
  action: SettingsSectionAction,
): boolean {
  switch (action._tag) {
    case "retryPlugin":
    case "openPluginWebsite":
      return body?._tag === "plugins-startup" && startupOffers(body, action);
    case "openAccount":
    case "openProviders":
      return body?._tag === "plugin-accounts" && accountsOffer(body, action);
  }
}

/** A website only for a plugin that cannot run here; trying again only after a failed start. */
function startupOffers(
  body: Extract<SettingsSectionBody, { readonly _tag: "plugins-startup" }>,
  action: Extract<SettingsSectionAction, { readonly pluginId: string }>,
): boolean {
  const plugin = body.plugins.find((entry) => entry.pluginId === action.pluginId);
  if (plugin === undefined) return false;
  if (action._tag === "retryPlugin")
    return body.canRetry && plugin.startup?.status === "failed" && plugin.startup.canRetry;
  return (
    plugin.hasHomepage &&
    !plugin.available &&
    (plugin.startup === null || plugin.startup.status === "failed")
  );
}

/**
 * An account that uses the plugin, or one it may connect once its options are done; Providers
 * itself only for a running plugin that adds its own provider.
 */
function accountsOffer(
  body: Extract<SettingsSectionBody, { readonly _tag: "plugin-accounts" }>,
  action: Extract<SettingsSectionAction, { readonly _tag: "openAccount" | "openProviders" }>,
): boolean {
  if (action._tag === "openProviders") return body.addsProvider && body.active;
  const named = (entry: { readonly instanceId: string }) => entry.instanceId === action.instanceId;
  return (
    body.accounts.some(named) || (body.active && !body.needsSetup && body.connectable.some(named))
  );
}

export type SectionActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "forbidden" | "failed" | "declined" | "busy" };

/** Whether the client asks the user in its own dialog before doing what the page asked. */
export const sectionActionAsks = (action: SettingsSectionAction) =>
  action._tag === "retryPlugin" || action._tag === "openPluginWebsite";

/** The native questions one page load has open and the asks its user turned down. */
export interface SectionPromptGate {
  asking: boolean;
  readonly declined: Set<string>;
}

export const newSectionPromptGate = (): SectionPromptGate => ({
  asking: false,
  declined: new Set(),
});

const promptKey = (action: SettingsSectionAction) => JSON.stringify(action);

/**
 * Opens the client's question for `action`, or refuses: one question at a time, and never again for
 * an ask the user turned down while this page shows, however often the page repeats it.
 */
export function openSectionPrompt(gate: SectionPromptGate, action: SettingsSectionAction): boolean {
  if (gate.asking || gate.declined.has(promptKey(action))) return false;
  gate.asking = true;
  return true;
}

export function closeSectionPrompt(
  gate: SectionPromptGate,
  action: SettingsSectionAction,
  accepted: boolean,
): void {
  gate.asking = false;
  if (!accepted) gate.declined.add(promptKey(action));
}

/**
 * Whether the client does an action the host already checked against the data it sent: only if
 * its data as it is now still offers it. Access and plugin state are read again when the action
 * arrives, since either may have changed after the page last heard.
 */
export function admitSectionAction(
  readNow: () => SettingsSectionBody | null,
  action: SettingsSectionAction,
): boolean {
  return sectionOffers(readNow(), action);
}
