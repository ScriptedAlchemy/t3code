import { useAtomValue } from "@effect/atom-react";
import { pluginPlacesBody } from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { serverEnvironment } from "../../state/server";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions";
import type { SettingsSectionPageBody } from "./components/SettingsSectionViews";

const nothingToDo = async () => false;

/** Where a running plugin shows up in this app, for web's control on the runtime page; it never acts. */
export function usePluginPlacesBody(
  environmentId: EnvironmentId,
  pluginId: string,
): SettingsSectionPageBody {
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const data = pluginPlacesBody({ config, environmentId, contributions, pluginId });
  return { data, readNow: () => data, perform: nothingToDo };
}
