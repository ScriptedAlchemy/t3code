import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { navigationPageRouteParams } from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import type { SearchResults } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  addPluginSearchResults,
  emptyPluginSearch,
  pluginReadOwner,
  pluginSearchAdmitted,
  pluginSearchProject,
  pluginSearchHits,
  pluginSearchMount,
  type PluginSearchScope,
} from "@t3tools/client-runtime/pluginRuntime/search";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListSection } from "../../components/ui/ListSection";
import { NavigationRow } from "../../components/ui/NavigationRow";
import { useProject } from "../../state/entities";
import { useDebouncedValue } from "../../state/queries";
import { serverEnvironment } from "../../state/server";
import { PullRequestSearchSheet } from "../pull-requests/PullRequestSearchSheet";
import { PluginRuntimeView } from "./PluginRuntimeView";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes";
import { searchResultOpening } from "./searchResultOpening";
import { useFeatureBridge } from "./useFeatureBridge";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions";

/**
 * Searches the plugins this environment runs, in this project or thread, with their own web search
 * sources. The runtime page runs the sources; this screen draws the results and opens each in its
 * plugin's page.
 */
export function PluginSearchScreen({ route }: StaticScreenProps<PluginSearchScope>) {
  const gt = useGT();
  const navigation = useNavigation();
  const scope = route.params;
  const environmentId = EnvironmentId.make(scope.environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const project = useProject({ environmentId, projectId: ProjectId.make(scope.projectId) });
  // A scratch or archived project is never searched, even when it changes under an open sheet.
  const admitted = pluginSearchProject(project)
    ? pluginSearchAdmitted(config, environmentId, contributions)
    : [];
  // Reads go through the host's feature bridge, bound to this project or thread.
  const bridge = useFeatureBridge(pluginReadOwner(scope), admitted);
  const mount = pluginSearchMount(scope, admitted, bridge.context);
  // A changed scope, grant or set of searched releases is a new page; its reads end with the old one.
  const mountKey = JSON.stringify(mount);
  const [text, setText] = useState("");
  const typed = text.trim().slice(0, 256);
  const query = useDebouncedValue(typed, 250);
  const [state, setState] = useState(() => emptyPluginSearch());
  if (state.query !== query) setState(emptyPluginSearch(query));
  const onResults = (results: SearchResults, answered: string) =>
    setState((current) =>
      current.query === answered ? addPluginSearchResults(current, results) : current,
    );
  const found = mount
    ? pluginSearchHits(state, mount, contributions)
    : { hits: [], emptyMessages: [], pending: false };
  const settled = query === typed && !found.pending;
  return (
    <PullRequestSearchSheet
      title={gt`Search plugins`}
      placeholder={gt`Search`}
      closeAccessibilityLabel={gt`Close plugin search`}
      clearAccessibilityLabel={gt`Clear plugin search`}
      query={text}
      onQueryChange={setText}
    >
      {({ paddingBottom }) => (
        <View className="flex-1">
          {mount ? (
            <PluginRuntimeView
              key={mountKey}
              environmentId={environmentId}
              mount={mount}
              handlers={bridge.handlers}
              label={gt`Plugin search`}
              fitContent
              query={query}
              onSearchResults={onResults}
            />
          ) : null}
          <ScrollView
            className="flex-1"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom }}
          >
            {found.hits.length > 0 ? (
              <ListSection separated>
                {found.hits.map((hit) => (
                  <NavigationRow
                    key={hit.key}
                    title={hit.title}
                    subtitle={hit.page.title}
                    onPress={() =>
                      // In the sheet's place over a sheet; pushed after Android's card, so Back
                      // returns to the results.
                      navigation.dispatch(
                        StackActions[searchResultOpening(Platform.OS)](
                          PLUGIN_RUNTIME_ROUTES["navigation.page"],
                          navigationPageRouteParams(hit.target),
                        ),
                      )
                    }
                  />
                ))}
              </ListSection>
            ) : !mount ? (
              <EmptyState
                title={gt`No plugin searches here`}
                detail={gt`None of the plugins this environment runs can search this project.`}
                variant="plain"
              />
            ) : !query ? null : !settled ? (
              <AppActivityIndicator className="my-8" />
            ) : (
              <EmptyState
                title={gt`No matches`}
                detail={found.emptyMessages[0] ?? gt`No plugin found anything for this search.`}
                variant="plain"
              />
            )}
          </ScrollView>
        </View>
      )}
    </PullRequestSearchSheet>
  );
}
