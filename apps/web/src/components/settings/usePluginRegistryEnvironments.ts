import { useAtomValue } from "@effect/atom-react";

import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import type { EnvironmentPresentation } from "../../state/environments";
import { serverEnvironment } from "../../state/server";

const registryPermissions = environmentAtomList(
  "web-plugin-registry-permissions",
  serverEnvironment.listPlugins.permissionAtom,
);

export function usePluginRegistryEnvironments(environments: readonly EnvironmentPresentation[]) {
  const configured = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.pluginRegistry === true,
  );
  const allowed = useAtomValue(
    registryPermissions(
      environmentIdsKey(configured.map((environment) => environment.environmentId)),
    ),
  );
  return configured.filter((_, index) => allowed[index]);
}
