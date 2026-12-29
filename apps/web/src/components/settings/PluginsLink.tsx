import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

/** From a plugin's control on another page to where its options are; nothing on that page itself. */
export function PluginDetailsLink({
  environmentId,
  pluginId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
  readonly children: ReactNode;
}) {
  const here = useLocation({
    select: ({ pathname }) => pathname === `/settings/plugins/${pluginId}`,
  });
  if (here) return null;
  return (
    <Link
      to="/settings/plugins/$"
      params={{ _splat: pluginId }}
      search={{ machine: environmentId, project: undefined, checkout: undefined }}
      className="block w-fit rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {children}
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
