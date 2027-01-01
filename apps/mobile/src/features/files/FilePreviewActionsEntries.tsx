import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";
import { filePreviewActionEntries } from "./filePreviewActionEntries";

/**
 * Each installed plugin's actions and preview contributions for this saved file, as the web file
 * preview shows them. Each opens over the file it read.
 */
export function FilePreviewActionsEntries(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly line: number | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const views = usePluginRuntimeContributions(props.environmentId, "view");
  const actions = filePreviewActionEntries({
    contributions: views,
    environmentId: String(props.environmentId),
    projectId: String(props.projectId),
    threadId: String(props.threadId),
    cwd: props.cwd,
    relativePath: props.relativePath,
    line: props.line,
    titleOf: (pluginId) =>
      config?.featurePlugins?.find((plugin) => plugin.pluginId === pluginId)?.title,
    composedTitle: gt`File actions`,
  });
  if (actions.length === 0) return null;
  return (
    <View className="border-t border-border bg-sheet">
      {actions.map((action) => (
        <ListActionRow
          key={action.id}
          label={action.title}
          description={gt`Open ${action.title} for this file`}
          onPress={() => navigation.navigate(action.route, action.params)}
        />
      ))}
    </View>
  );
}
