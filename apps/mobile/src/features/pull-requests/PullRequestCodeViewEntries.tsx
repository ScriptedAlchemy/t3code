import { useNavigation } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";
import { pullRequestParams, type PullRequestParams } from "./usePullRequestDiff";

/** Each installed code view, such as PR Lens, opened over this pull request's changes. */
export function PullRequestCodeViewEntries(props: { readonly params: PullRequestParams }) {
  const gt = useGT();
  const navigation = useNavigation();
  const views = usePluginRuntimeContributions(
    EnvironmentId.make(props.params.environmentId),
    "pull-request.code-view",
  );
  if (views.length === 0) return null;
  return (
    <View className="pb-2">
      {views.map((view) => (
        <ListActionRow
          key={view.id}
          label={view.title}
          description={gt`Review these changes in ${view.title}`}
          onPress={() =>
            navigation.navigate(PLUGIN_RUNTIME_ROUTES["pull-request.code-view"], {
              ...pullRequestParams(props.params),
              contributionId: view.id,
              title: view.title,
            })
          }
        />
      ))}
    </View>
  );
}
