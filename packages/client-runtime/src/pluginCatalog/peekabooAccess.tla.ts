// Peekaboo's native controls widen Computer Use access only for a connection that may: one with
// native input, while the plugin can keep the grant and no restriction waits to save, on the Mac
// and grant the user saw. Grants, the plugin and the server's status change between the read the
// screen shows and the press; peekabooAccessRules.ts decides at the press.
import type { PeekabooAccessInput, PeekabooAccessStatus } from "@t3tools/contracts/peekabooAccess";

import { peekabooMaySend, type PeekabooPluginState } from "./peekabooAccessRules.ts";

const host = { environmentId: "env", id: "a".repeat(64), name: "h" };
const other = { ...host, id: "b".repeat(64) };

/** This connection holds native input now. */
let canGrant = true;
let plugin: PeekabooPluginState = "enabled";
/** The Mac the server runs threads on now, and the grant it holds. */
let serverHost = host;
let granted = false;
/** The status the screen last read, which a press is checked against. */
let read: PeekabooAccessStatus | undefined = undefined;
/** The client sent a widening it could not justify at the press. */
let wrongWiden = false;

const statusNow = (): PeekabooAccessStatus =>
  ({
    executionHost: serverHost,
    companion: "installed",
    access: granted ? { id: "g", level: "observe", grantedAt: "2026-12-31T00:00:00.000Z" } : null,
    os: { state: "ready" },
  }) as unknown as PeekabooAccessStatus;

export const grantRevoked = () => {
  canGrant = false;
};
export const grantRestored = () => {
  canGrant = true;
};
export const pluginDisabled = () => {
  plugin = "disabled";
};
export const pluginEnabled = () => {
  plugin = "enabled";
};
export const threadsMoveToAnotherMac = () => {
  serverHost = other;
};
export const observeGranted = () => {
  granted = true;
};
export const accessRevoked = () => {
  granted = false;
};
/** The screen asks the server for its status, which may be out of date by the press. */
export const screenReads = () => {
  read = statusNow();
};

function press(input: PeekabooAccessInput) {
  if (!peekabooMaySend(input, { canManage: true, canGrant, status: read, plugin })) return;
  if (!canGrant || plugin !== "enabled") wrongWiden = true;
}

/** The user turns on full access for the Mac the screen shows. */
export const userEnables = () => {
  const saw = read?.executionHost;
  if (!saw) return;
  press({ action: "enable", environmentId: saw.environmentId, executionHost: saw.id } as never);
};

/** The user widens an observe grant to full access, naming the grant the screen shows. */
export const userWidens = () => {
  const saw = read?.executionHost;
  const grant = read?.access;
  if (!saw || !grant) return;
  press({
    action: "set-level",
    level: "full",
    environmentId: saw.environmentId,
    executionHost: saw.id,
    grantId: grant.id,
  } as never);
};

/** Access widens only with native input, for a plugin that keeps it. */
export const widensOnlyWithGrantAndPlugin = () => !wrongWiden;
