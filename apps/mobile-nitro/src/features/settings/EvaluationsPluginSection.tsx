import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  MODEL_EVALUATIONS_PLUGIN_ID,
  modelEvaluationOptOutsAtom,
  modelEvaluationsInactiveNotice,
  modelEvaluationsNeedPlugin,
} from "@t3tools/client-runtime/modelEvaluations";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ToggleRow } from "./controls.tsx";

/** For an environment opted in to scoring whose evaluation plugin is not running. */
export function EvaluationsPluginSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { environmentId, label } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const optedOut = useAtomValue(modelEvaluationOptOutsAtom).has(environmentId);
  const setOptOuts = useAtomSet(modelEvaluationOptOutsAtom);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const needsPlugin = modelEvaluationsNeedPlugin(config);
  if (!config || config.environment.capabilities.modelEvaluations === true) return null;
  if (!needsPlugin && !optedOut) return null;
  const managed = isManagedSettingPath(config.managedPolicy, "enableModelEvaluations");
  const turnOff = async () => {
    setPending(true);
    setProblem(null);
    setOptOuts((current) => new Set([...current, environmentId]));
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { enableModelEvaluations: false } } },
      { reportFailure: false },
    );
    setPending(false);
    setProblem(pluginCommandProblem(result, m));
  };
  return (
    <GroupedSection
      separated
      title={m(msg`Model evaluations · ${{ environment: label }}`)}
      problem={problem ?? undefined}
      footer={m(modelEvaluationsInactiveNotice(config))}
    >
      <ToggleRow
        key="enabled"
        title={m(msg("Blind model evaluations"))}
        {...(managed
          ? {
              description: m(
                msg`Managed by ${{ organization: config.managedPolicy?.organization }}.`,
              ),
            }
          : canWrite
            ? {}
            : { description: m(msg("This connection cannot change environment settings.")) })}
        value={needsPlugin}
        disabled={!needsPlugin || managed || !canWrite || pending}
        onChange={(enabled) => {
          if (!enabled) void turnOff();
        }}
      />
      {config.environment.capabilities.pluginCatalog === true ? (
        <GroupedRow
          key="plugin"
          title={m(msg`Open the plugin on ${{ environment: label }}`)}
          chevron
          onPress={() =>
            navigation.push("Plugin", { environmentId, pluginId: MODEL_EVALUATIONS_PLUGIN_ID })
          }
        />
      ) : null}
    </GroupedSection>
  );
}
