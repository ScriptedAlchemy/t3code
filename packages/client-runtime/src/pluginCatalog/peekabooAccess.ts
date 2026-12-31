import { msg } from "gt-i18n";

import type { PeekabooPermissions } from "./peekabooAccessRules.ts";

/** What both native clients say about Peekaboo access, in web's words. */
export const PEEKABOO_COPY = {
  row: msg("Computer Use access"),
  rowDetail: msg("Let agents observe and click Mac app windows on this environment."),
  manage: msg("Manage access"),
  failed: msg("Could not update Peekaboo access."),
  intro: msg(
    "Agents use Peekaboo through T3 Code on the Mac that runs their threads. You choose access once for that Mac and your macOS user.",
  ),
  recheck: msg("Recheck"),
  loading: msg("Loading…"),
  saving: msg("Saving…"),
  unsaved: msg(
    "The restriction is active, but could not be saved. Retry before restarting T3 Code.",
  ),
  retrySave: msg("Retry save"),
  noHost: msg("Peekaboo needs this environment to run on a Mac with a signed-in user."),
  full: msg("Full access"),
  observe: msg("Observe only"),
  off: msg("Off"),
  level: msg("Peekaboo access level"),
  scopes: msg(
    "This connection has Change environment settings (settings:write). Full access also requires Control native previews (native:input). macOS permissions are separate.",
  ),
  fullDetail: msg("Observe windows and click in them."),
  observeDetail: msg("Capture windows without clicking."),
  turnOff: msg("Turn off Peekaboo access"),
  covers: msg(
    "It covers every thread on this Mac for your macOS user, and lasts until you change it here. T3 Code does not ask again.",
  ),
  limits: msg(
    "Thread permission modes, host policy and macOS privacy settings still apply. Linked environments and other Macs get no access.",
  ),
  permissions: msg("macOS permissions"),
  screen: msg("Screen Recording (Screen & System Audio Recording on macOS 15 or later)"),
  input: msg("Accessibility (Device Control and Data Access on macOS 27 or later)"),
  neverChanges: msg("T3 Code never changes these settings. Recheck after you allow them."),
} as const;

export const peekabooTitle = (environment: string) => msg`Peekaboo on ${{ environment }}`;
export const peekabooAccessOn = (host: string) => msg`Access on ${{ host }}`;
export const peekabooFullAccessLets = (host: string) =>
  msg`Full access lets agents list apps and windows on ${{ host }}, capture the window they choose and click in it.`;
export const peekabooTurnOn = (host: string) => msg`Turn on full access for ${{ host }}`;
export const peekabooAllowUnder = (host: string) =>
  msg`On ${{ host }}, open System Settings, then Privacy & Security, and allow Peekaboo under:`;

/** The sentence for a permissions state that is one sentence; `missing` lists its own. */
export function peekabooPermissionsNote(permissions: PeekabooPermissions) {
  switch (permissions.kind) {
    case "restart":
      return msg("Restart T3 Code to use the Peekaboo plugin.");
    case "enable":
      return msg("Enable the Peekaboo plugin and restart T3 Code to use it again.");
    case "unavailable":
      return msg("Unavailable");
    case "companion":
      return msg("The Peekaboo plugin could not load. Check its installation and restart T3 Code.");
    case "ready":
      return msg("Peekaboo has the macOS permissions it needs.");
    case "missing":
      return null;
    case "unknown":
      switch (permissions.reason) {
        case "unsupported-host":
          return msg("Peekaboo runs only on macOS.");
        case "peekaboo-not-installed":
          return msg("Install the Peekaboo CLI on this Mac, then recheck.");
        case "peekaboo-bridge-unavailable":
          return msg("Open Peekaboo.app on this Mac and start its Bridge, then recheck.");
        case "peekaboo-incompatible":
          return msg("This Peekaboo version is not supported.");
        default:
          return msg("T3 Code could not read macOS permissions.");
      }
  }
}
