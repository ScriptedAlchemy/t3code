import { useAtomValue } from "@effect/atom-react";
import {
  holdsToolApproval,
  pluginToolApprovals,
} from "@t3tools/client-runtime/state/shared-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { codexMcpToolApprovalKey, type CodexMcpToolApproval } from "@t3tools/contracts/settings";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSectionViews } from "./components/SettingsSectionViews";

/**
 * A feature plugin's always-allowed tools, with the way to take each back, as web's plugin page
 * lists them. The revoke stays a native control: it checks access and that the environment still
 * holds the approval when pressed.
 */
export function PluginToolApprovals(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: string;
}) {
  const { environmentId, pluginId } = props;
  const gt = useGT();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const settings = useAtomValue(configAtom, (config) => config?.settings);
  const projects = useProjects();
  const permission = serverEnvironment.updateSettings.permissionAtom(environmentId);
  const allowed = useAtomValue(permission);
  const canRevoke = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && allowed;
  const update = useAtomCommand(serverEnvironment.updateSettings, {
    label: "plugin tool approval revoke",
    reportFailure: true,
  });
  const [pending, setPending] = useState(false);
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
    await update({ environmentId, input: { patch: { revokeCodexMcpToolApprovals: [approval] } } });
    setPending(false);
  };
  if (approvals.length === 0) return null;
  return (
    <SettingsSectionViews sectionId="plugin-tool-approvals" environmentId={environmentId}>
      <SettingsSection
        title={gt`Always allowed tools`}
        footer={gt`Agents use these tools without asking you.`}
      >
        {approvals.map(({ approval, toolId, detail }) => (
          <View
            key={codexMcpToolApprovalKey(approval)}
            className="min-h-16 flex-row items-center gap-2 border-t border-border-subtle ps-4 pe-1 first:border-t-0"
          >
            <View className="min-w-0 flex-1 gap-1 py-3">
              <Text textRole="body" className="text-foreground">
                {toolId}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {detail}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${gt`Revoke approval for ${{ tool: toolId }}`} · ${detail}`}
              className="min-h-[48px] justify-center px-3 active:opacity-60 disabled:opacity-45"
              disabled={!canRevoke || pending}
              onPress={() => void revoke(approval)}
            >
              <Text className="text-sm font-t3-medium text-primary-text">{gt`Revoke`}</Text>
            </Pressable>
          </View>
        ))}
      </SettingsSection>
    </SettingsSectionViews>
  );
}
