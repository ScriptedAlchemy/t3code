import { useAtomValue } from "@effect/atom-react";
import { createAcpAgentSearchAtom } from "@t3tools/client-runtime/acp-agents";
import { matrixEnvironmentIds } from "@t3tools/client-runtime/environment-matrix";
import {
  buildProviderRows,
  createProvidersEnvironmentsAtom,
  providersEnvironmentsInScope,
} from "@t3tools/client-runtime/providers-matrix";

import { environmentPresentations } from "../../state/environments.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

const providersEnvironmentsAtom = createProvidersEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  providersValueAtom: serverEnvironment.providersValueAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

export const acpAgentSearchAtom = createAcpAgentSearchAtom(serverEnvironment.searchAcpRegistry);

/** The environments the Settings filter counts, whatever project it is on. */
export function useSettingsEnvironments() {
  const { selectedIds } = useSettingsScopeFilter();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return useAtomValue(
    providersEnvironmentsAtom(JSON.stringify(matrixEnvironmentIds(presentations, selectedIds))),
  );
}

/** The environments and project the Settings filter counts, and their provider accounts. */
export function useProviderAccounts() {
  const { selectedProjectKey, projectGroups } = useSettingsScopeFilter();
  const all = useSettingsEnvironments();
  const environments = providersEnvironmentsInScope(all, projectGroups, selectedProjectKey);
  return {
    environments,
    online: environments.filter((environment) => environment.online),
    rows: buildProviderRows(environments, projectGroups, selectedProjectKey),
    projectSelected: selectedProjectKey !== null,
  };
}
