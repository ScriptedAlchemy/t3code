import { useAtomValue } from "@effect/atom-react";
import { pluginPlacesBody } from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { serverEnvironment } from "../../state/server.ts";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions.ts";
import type { SettingsSectionPageBody } from "./SettingsSectionViews.tsx";

const nothingToDo = async () => false;

/** apps/mobile's usePluginPlacesBody: where a running plugin shows up here; it never acts. */
export function usePluginPlacesBody(
  environmentId: EnvironmentId,
  pluginId: string,
): SettingsSectionPageBody {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const data = pluginPlacesBody({ config, environmentId, contributions, pluginId });
  return { data, readNow: () => data, perform: nothingToDo };
}
