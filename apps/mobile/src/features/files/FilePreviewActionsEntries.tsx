import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { isPluginRuntimeKind } from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { serverEnvironment } from "../../state/server";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";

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
  const actions = usePluginRuntimeContributions(props.environmentId, "view").filter((view) =>
    isPluginRuntimeKind(
      view,
      "view.contribution:file.preview.actions",
      "view.contribution:file.preview",
    ),
  );
  if (actions.length === 0) return null;
  return (
    <View className="border-t border-border bg-sheet">
      {actions.map((action) => {
        const title =
          config?.featurePlugins?.find(({ pluginId }) => pluginId === action.pluginId)?.title ??
          action.pluginId;
        return (
          <ListActionRow
            key={action.id}
            label={title}
            description={gt`Open ${title} for this file`}
            onPress={() =>
              navigation.navigate("FilePreviewActions", {
                environmentId: String(props.environmentId),
                projectId: String(props.projectId),
                threadId: String(props.threadId),
                cwd: props.cwd,
                path: props.relativePath,
                ...(props.line === null ? {} : { line: String(props.line) }),
                view: action.view === "file.preview" ? "file.preview" : "file.preview.actions",
                contributionId: action.id,
                pluginId: action.pluginId,
                releaseId: action.releaseId,
                title,
              })
            }
          />
        );
      })}
    </View>
  );
}
