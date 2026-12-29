import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

export function PluginDetailsLink({
  environmentId,
  pluginId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly children: ReactNode;
}) {
  const target = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) => {
    if (
      config?.providerPlugins?.some((plugin) => plugin.pluginId === pluginId) ||
      config?.featurePlugins?.some((plugin) => plugin.pluginId === pluginId)
    ) {
      return "details";
    }
    return config?.environment.capabilities.pluginCatalog ? "catalog" : null;
  });
  const pathname = useLocation({ select: (location) => location.pathname });
  if (
    !target ||
    pathname === `/settings/plugins/${pluginId}` ||
    (target === "catalog" && pathname === "/settings/plugins")
  ) {
    return null;
  }
  return (
    <Link
      {...(target === "details"
        ? { to: "/settings/plugins/$", params: { _splat: pluginId } }
        : { to: "/settings/plugins" })}
      search={{ machine: environmentId, project: undefined, checkout: undefined }}
      className="block w-fit rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {target === "details" ? children : <T>Open Plugins</T>}
    </Link>
  );
}

/** Points to Plugins from the pages that used to manage them. */
export function PluginsLink({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.pluginCatalog === true,
  );
  if (!supported) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 text-xs text-muted-foreground sm:px-4">
      <p>{children}</p>
      <Button
        size="xs"
        variant="outline"
        render={
          <Link
            to="/settings/plugins"
            search={{ machine: environmentId, project: undefined, checkout: undefined }}
          />
        }
      >
        <T>Open Plugins</T>
      </Button>
    </div>
  );
}
