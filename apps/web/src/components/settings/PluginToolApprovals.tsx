import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pluginToolApprovals } from "@t3tools/client-runtime/state/shared-settings";
import { codexMcpToolApprovalKey } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** The plugin's tools the user always allows, with the way to take that back. */
export function PluginToolApprovals({
  pluginId,
  environmentId,
}: {
  readonly pluginId: string;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const projects = useProjects();
  const settings = useEnvironmentSettings(environmentId);
  const canRevoke = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const approvals = pluginToolApprovals(
    settings,
    pluginId,
    (projectId) =>
      projects.find((item) => item.environmentId === environmentId && item.id === projectId)?.title,
  );
  if (approvals.length === 0) return null;
  return (
    <SettingsSection
      id="plugin-tool-approvals"
      title={gt`Always allowed tools`}
      description={gt`Agents use these tools without asking you.`}
    >
      {approvals.map(({ approval, toolId, detail }) => (
        <SettingsRow
          key={codexMcpToolApprovalKey(approval)}
          className="wrap-anywhere"
          title={toolId}
          description={detail}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={!canRevoke}
              aria-label={`${gt`Revoke approval for ${{ tool: toolId }}`} · ${detail}`}
              onClick={() =>
                void updateSettings({
                  environmentId,
                  input: { patch: { revokeCodexMcpToolApprovals: [approval] } },
                })
              }
            >
              <T>Revoke</T>
            </Button>
          }
        />
      ))}
    </SettingsSection>
  );
}
