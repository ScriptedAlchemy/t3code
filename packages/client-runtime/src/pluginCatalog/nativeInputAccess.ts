import { msg } from "gt-i18n";

import type { NativeInputPermissions } from "./nativeInputAccessRules.ts";

/**
 * What both native clients say about Computer Use access, in web's words. The access is the Mac's,
 * so it is named for what it allows. Sentences about one plugin take that plugin's title.
 */
export const NATIVE_INPUT_COPY = {
  row: msg("Computer Use access"),
  rowDetail: msg("Let agents observe and click Mac app windows on this environment."),
  manage: msg("Manage access"),
  failed: msg("Could not update Computer Use access."),
  recheck: msg("Recheck"),
  loading: msg("Loading…"),
  saving: msg("Saving…"),
  unsaved: msg(
    "The restriction is active, but could not be saved. Retry before restarting T3 Code.",
  ),
  retrySave: msg("Retry save"),
  full: msg("Full access"),
  observe: msg("Observe only"),
  off: msg("Off"),
  level: msg("Computer Use access level"),
  scopes: msg(
    "This connection has Change environment settings (settings:write). Full access also requires Control native previews (native:input). macOS permissions are separate.",
  ),
  fullDetail: msg("Observe windows and click in them."),
  observeDetail: msg("Capture windows without clicking."),
  turnOff: msg("Turn off Computer Use access"),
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

export const nativeInputIntro = (title: string) =>
  msg`Agents use ${{ title }} through T3 Code on the Mac that runs their threads. You choose access once for that Mac and your macOS user.`;
export const nativeInputNoHost = (title: string) =>
  msg`${{ title }} needs this environment to run on a Mac with a signed-in user.`;
export const nativeInputTitle = (title: string, environment: string) =>
  msg`${{ title }} on ${{ environment }}`;
export const nativeInputAccessOn = (host: string) => msg`Access on ${{ host }}`;
export const nativeInputFullAccessLets = (host: string) =>
  msg`Full access lets agents list apps and windows on ${{ host }}, capture the window they choose and click in it.`;
export const nativeInputTurnOn = (host: string) => msg`Turn on full access for ${{ host }}`;
export const nativeInputAllowUnder = (host: string, title: string) =>
  msg`On ${{ host }}, open System Settings, then Privacy & Security, and allow ${{ title }} under:`;

/** The sentence for a permissions state that is one sentence; `missing` lists its own. */
export function nativeInputPermissionsNote(permissions: NativeInputPermissions, title: string) {
  switch (permissions.kind) {
    case "restart":
      return msg`Restart T3 Code to use the ${{ title }} plugin.`;
    case "enable":
      return msg`Enable the ${{ title }} plugin and restart T3 Code to use it again.`;
    case "unavailable":
      return msg("Unavailable");
    case "companion":
      return msg`The ${{ title }} plugin could not load. Check its installation and restart T3 Code.`;
    case "ready":
      return msg`${{ title }} has the macOS permissions it needs.`;
    case "missing":
      return null;
    case "unknown":
      switch (permissions.reason) {
        case "unsupported-host":
          return msg`${{ title }} runs only on macOS.`;
        case "driver-not-installed":
          return msg`${{ title }}'s helper app is not installed on this Mac. Restart T3 Code to install it, then recheck.`;
        case "driver-unavailable":
          return msg`${{ title }}'s helper did not start on this Mac. Restart T3 Code, then recheck.`;
        case "driver-incompatible":
          return msg`This version of ${{ title }}'s helper is not supported.`;
        default:
          return msg("T3 Code could not read macOS permissions.");
      }
  }
}
