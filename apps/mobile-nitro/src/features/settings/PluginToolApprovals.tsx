import { useAtomValue } from "@effect/atom-react";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  holdsToolApproval,
  pluginToolApprovals,
} from "@t3tools/client-runtime/state/shared-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { codexMcpToolApprovalKey, type CodexMcpToolApproval } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

/**
 * apps/mobile's PluginToolApprovals: a feature plugin's always-allowed tools, each revoked with a
 * native control that checks access and that the environment still holds it when pressed.
 */
export function PluginToolApprovals(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const { environmentId, pluginId } = props;
  const m = useMessages();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const settings = useAtomValue(configAtom, (config) => config?.settings);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const canRevoke = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && allowed;
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const approvals = settings
    ? pluginToolApprovals(
        settings,
        pluginId,
        (projectId) =>
          projects.find((item) => item.environmentId === environmentId && item.id === projectId)
            ?.title,
      )
    : [];
  const revoke = async (approval: CodexMcpToolApproval) => {
    if (
      pending ||
      !readEnvironmentScope(environmentId, AuthSettingsWriteScope) ||
      !appAtomRegistry.get(permission) ||
      !holdsToolApproval(appAtomRegistry.get(configAtom)?.settings, approval)
    )
      return;
    setPending(true);
    setProblem(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { revokeCodexMcpToolApprovals: [approval] } } },
      { reportFailure: false },
    );
    setPending(false);
    setProblem(pluginCommandProblem(result, m));
  };
  if (approvals.length === 0) return null;
  return (
    <SettingsSectionViews sectionId="plugin-tool-approvals" environmentId={environmentId}>
      <GroupedSection
        title={m(msg("Always allowed tools"))}
        footer={m(msg("Agents use these tools without asking you."))}
        problem={problem ?? undefined}
      >
        {approvals.map(({ approval, toolId, detail }) => (
          <GroupedRow
            key={codexMcpToolApprovalKey(approval)}
            title={toolId}
            subtitle={detail}
            accessory={
              <Button
                label={m(msg("Revoke"))}
                tone="secondary"
                disabled={!canRevoke || pending}
                onPress={() => void revoke(approval)}
              />
            }
          />
        ))}
      </GroupedSection>
    </SettingsSectionViews>
  );
}
