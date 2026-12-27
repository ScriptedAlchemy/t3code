import { redirect, type ParsedLocation, type SearchMiddleware } from "@tanstack/react-router";

import {
  validateSettingsScopeSearch,
  type ResolvedSettingsScope,
  type SettingsScopeSearch,
} from "./settingsScope";
import { PEEKABOO_PLUGIN_ID } from "@t3tools/client-runtime/pluginCatalog";
import { movedSettingsPath } from "./settingsSearch";

export function validateSettingsRouteSearch(raw: Record<string, unknown>) {
  const scope = validateSettingsScopeSearch(raw);
  if (
    typeof raw.environmentId === "string" &&
    raw.environmentId.trim().length > 0 &&
    scope.machine === undefined &&
    scope.project === undefined
  ) {
    return { ...scope, machine: raw.environmentId };
  }
  return scope;
}

const SCOPE_KEYS = [
  "project",
  "machine",
  "checkout",
] as const satisfies readonly (keyof SettingsScopeSearch)[];
const TARGET_INPUT_KEYS = [...SCOPE_KEYS, "environmentId"];

export const retainSettingsScope: SearchMiddleware<SettingsScopeSearch> = ({ search, next }) => {
  const result = next(search);
  if (TARGET_INPUT_KEYS.some((key) => Object.hasOwn(result, key))) return result;
  const previousScope = Object.fromEntries(
    SCOPE_KEYS.filter((key) => search[key] !== undefined).map((key) => [key, search[key]]),
  );
  return { ...previousScope, ...result };
};

// Tools offers the connected environments eligible for the requested section itself.
export function shouldShowSettingsReconnect(
  pathname: string,
  scope: ResolvedSettingsScope,
  connectedCount: number,
) {
  return pathname !== "/settings/tools" && scope.kind === "environment" && connectedCount === 0;
}

export function redirectSettingsEntry({ location }: { location: ParsedLocation }) {
  const pathname = location.pathname.replace(/\/+$/, "");
  if (pathname === "/settings") {
    throw redirect({ to: "/settings/general", hash: true, replace: true });
  }
  // Plugin controls that used to be on other pages.
  switch (`${pathname}#${location.hash}`) {
    case "/settings/providers#provider-plugins":
    case "/settings/tools#feature-companions":
      throw redirect({ to: "/settings/plugins", search: true, hash: "plugins", replace: true });
    case "/settings/tools#peekaboo-access":
      throw redirect({
        to: "/settings/plugins/$",
        params: { _splat: PEEKABOO_PLUGIN_ID },
        search: true,
        hash: true,
        replace: true,
      });
  }
  const moved = movedSettingsPath(pathname, location.hash);
  if (moved) throw redirect({ to: moved, search: true, hash: true, replace: true });
}
