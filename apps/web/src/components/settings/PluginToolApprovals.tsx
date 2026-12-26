import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { codexMcpToolApprovalKey } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** The plugin's own name for a tool, if the tool is this plugin's. The server hashes both into the tool name. */
function ownToolId(pluginId: string, tool: string) {
  const [, hash, localId] = /^t3_plugin_([0-9a-f]{16})_(.+)$/s.exec(tool) ?? [];
  if (localId === undefined) return undefined;
  const digest = bytesToHex(sha256(utf8ToBytes(JSON.stringify([pluginId, localId]))));
  return digest.startsWith(hash!) ? localId : undefined;
}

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
  const approvals = settings.codexMcpToolApprovals.flatMap((approval) => {
    const toolId = ownToolId(pluginId, approval.tool);
    return toolId === undefined ? [] : [{ approval, toolId }];
  });
  if (approvals.length === 0) return null;
  return (
    <SettingsSection
      id="plugin-tool-approvals"
      title={gt`Always allowed tools`}
      description={gt`Agents use these tools without asking you.`}
    >
      {approvals.map(({ approval, toolId }) => {
        const { projectId, instanceId } = approval;
        const project = projects.find(
          (item) => item.environmentId === environmentId && item.id === projectId,
        );
        const detail = [
          project?.title ?? projectId,
          settings.providerInstances[instanceId]?.displayName ??
            (instanceId === "codex" ? "Codex" : instanceId),
        ].join(" · ");
        return (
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
        );
      })}
    </SettingsSection>
  );
}
