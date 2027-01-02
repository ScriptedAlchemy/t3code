import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { navigationPageRouteParams } from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import type { SearchResults } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  addPluginSearchResults,
  emptyPluginSearch,
  failPluginSearch,
  pluginReadOwner,
  pluginSearchAdmitted,
  pluginSearchProject,
  pluginSearchHits,
  pluginSearchHitScreen,
  pluginSearchFor,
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
import { openPluginScreen } from "../settings/openPluginScreen";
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
  // Answers belong to one query on one page: a remounted page never shows the old page's answers.
  const [state, setState] = useState(() => emptyPluginSearch());
  const current = pluginSearchFor(state, query, mountKey);
  if (current !== state) setState(current);
  const onResults = (results: SearchResults, answered: string) =>
    setState((latest) =>
      latest.query === answered && latest.page === mountKey
        ? addPluginSearchResults(latest, results)
        : latest,
    );
  // A page that fails or goes offline answers nothing, so the search must not wait for it.
  const onFailed = () =>
    setState((latest) => (latest.page === mountKey ? failPluginSearch(latest) : latest));
  const found = mount
    ? pluginSearchHits(current, mount, contributions)
    : { hits: [], emptyMessages: [], pending: false, failed: false };
  const label = gt`Plugin search`;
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
              label={label}
              fitContent
              query={query}
              onSearchResults={onResults}
              onFailed={onFailed}
            />
          ) : null}
          <ScrollView
            className="flex-1"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom }}
          >
            {found.hits.length > 0 ? (
              <ListSection separated>
                {found.hits.map((hit) => {
                  const screen = pluginSearchHitScreen(config, hit);
                  return (
                    <NavigationRow
                      key={hit.key}
                      title={hit.title}
                      subtitle={screen?.title ?? hit.page.title}
                      onPress={() => {
                        // In the sheet's place over a sheet; pushed after Android's card, so Back
                        // returns to the results.
                        const opening = searchResultOpening(Platform.OS);
                        if (screen) openPluginScreen(screen.target, true, opening);
                        else
                          navigation.dispatch(
                            StackActions[opening](
                              PLUGIN_RUNTIME_ROUTES["navigation.page"],
                              navigationPageRouteParams(hit.target),
                            ),
                          );
                      }}
                    />
                  );
                })}
              </ListSection>
            ) : !mount ? (
              <EmptyState
                title={gt`No plugin searches here`}
                detail={gt`None of the plugins this environment runs can search this project.`}
                variant="plain"
              />
            ) : !query ? null : found.failed ? (
              <EmptyState
                title={label}
                detail={gt`${label} couldn't load. Check that the plugin is running and try again.`}
                variant="plain"
              />
            ) : !settled ? (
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
