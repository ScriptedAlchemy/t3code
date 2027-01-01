// nativeInputAccess.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type {
  NativeInputAccessAction,
  NativeInputAccessStatus,
} from "@t3tools/contracts/nativeInputAccess";

/** The saved plugin, which a running server follows only after a restart. */
export type NativeInputPluginState = "enabled" | "disabled" | "absent";

/**
 * Whether this connection may widen Computer Use access: it needs native input as well as settings,
 * no restriction may be waiting to save, and the plugin must be there to keep the grant. Installing
 * the plugin forgets earlier access, so access given without it would not last.
 */
export function nativeInputCanWiden(
  canGrant: boolean,
  status: NativeInputAccessStatus,
  plugin: NativeInputPluginState | undefined,
): boolean {
  return (
    canGrant &&
    !status.pendingRestriction &&
    status.companion !== "disabled" &&
    plugin !== "absent" &&
    plugin !== "disabled"
  );
}

/** What the macOS permissions part says for one status. */
export type NativeInputPermissions =
  | { readonly kind: "restart" | "enable" | "unavailable" | "companion" | "ready" }
  | { readonly kind: "missing"; readonly screen: boolean; readonly input: boolean }
  | { readonly kind: "unknown"; readonly reason: string };

export function nativeInputPermissions(
  status: NativeInputAccessStatus,
  plugin: NativeInputPluginState | undefined,
): NativeInputPermissions {
  const running = status.companion === "installed" || status.companion === "unavailable";
  if (!running && plugin === "enabled") return { kind: "restart" };
  if (plugin === "disabled" || (status.companion === "disabled" && plugin !== "absent"))
    return { kind: "enable" };
  if (!running || plugin === "absent") return { kind: "unavailable" };
  if (
    status.companion === "unavailable" ||
    (status.os.state === "unknown" && status.os.reason === "companion-unavailable")
  )
    return { kind: "companion" };
  if (status.os.state === "ready") return { kind: "ready" };
  if (status.os.state === "missing")
    return {
      kind: "missing",
      screen: status.os.permissions.includes("screen-recording"),
      input:
        status.os.permissions.includes("accessibility") ||
        status.os.permissions.includes("event-synthesizing"),
    };
  return { kind: "unknown", reason: status.os.reason };
}

/**
 * Whether a native control may send `input` now, by this connection's access and the status as
 * read when pressed. Narrowing access is always allowed to a connection that manages it; widening
 * names the Mac and grant the user saw, which must still be the ones the status reports.
 */
export function nativeInputMaySend(
  input: NativeInputAccessAction,
  live: {
    readonly canManage: boolean;
    readonly canGrant: boolean;
    readonly status: NativeInputAccessStatus | undefined;
    readonly plugin: NativeInputPluginState | undefined;
  },
): boolean {
  if (!live.canManage) return false;
  const widening =
    input.action === "enable" || (input.action === "set-level" && input.level === "full")
      ? input
      : null;
  if (widening === null) return true;
  const { status } = live;
  if (status === undefined || !nativeInputCanWiden(live.canGrant, status, live.plugin))
    return false;
  const host = status.executionHost;
  if (
    host === null ||
    host.environmentId !== widening.environmentId ||
    host.id !== widening.executionHost
  )
    return false;
  return widening.action === "enable"
    ? status.access === null
    : status.access !== null && status.access.id === widening.grantId;
}
