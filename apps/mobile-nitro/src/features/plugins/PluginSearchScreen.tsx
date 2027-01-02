import { useAtomValue } from "@effect/atom-react";
import { navigationPageRouteParams } from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import type { SearchResults } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  addPluginSearchResults,
  emptyPluginSearch,
  failPluginSearch,
  pluginReadOwner,
  pluginSearchAdmitted,
  pluginSearchProject,
  pluginSearchFor,
  pluginSearchHits,
  pluginSearchHitScreen,
  pluginSearchMount,
} from "@t3tools/client-runtime/pluginRuntime/search";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { projectAtomOrNone } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { openPluginScreen } from "../settings/openPluginScreen.ts";
import { PluginRuntimeView } from "./PluginRuntimeView.tsx";
import { PLUGIN_RUNTIME_ROUTES } from "./runtimeRoutes.ts";
import { useFeatureBridge } from "./useFeatureBridge.ts";
import { usePluginRuntimeSelection } from "./usePluginRuntimeContributions.ts";

/**
 * apps/mobile's PluginSearchScreen: searches the plugins this environment runs, in this project or
 * thread, with their own web search sources, and opens each result in its plugin's page.
 */
export function PluginSearchScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const scope = useRoute().params as DetailRoutes["PluginSearch"];
  const { environmentId } = scope;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const project = useAtomValue(projectAtomOrNone(environmentId, ProjectId.make(scope.projectId)));
  // A scratch or archived project is never searched, even when it changes under an open screen.
  const admitted = pluginSearchProject(project)
    ? pluginSearchAdmitted(config, environmentId, contributions)
    : [];
  // Reads go through the host's feature bridge, bound to this project or thread.
  const bridge = useFeatureBridge(pluginReadOwner(scope), admitted);
  const mount = pluginSearchMount(scope, admitted, bridge.context);
  // A changed scope, grant or set of searched releases is a new page; its reads end with the old one.
  const mountKey = JSON.stringify(mount);
  const [query, setQuery] = useState("");
  const sent = query.trim().slice(0, 256);
  // Answers belong to one query on one page: a remounted page never shows the old page's answers.
  const [state, setState] = useState(() => emptyPluginSearch());
  const current = pluginSearchFor(state, sent, mountKey);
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
  const label = m(msg("Plugin search"));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        search={{ placeholder: m(msg("Search plugins")), debounceMs: 250, onChange: setQuery }}
      />
      {mount ? (
        <PluginRuntimeView
          key={mountKey}
          environmentId={environmentId}
          mount={mount}
          handlers={bridge.handlers}
          label={label}
          fitContent
          query={sent}
          onSearchResults={onResults}
          onFailed={onFailed}
        />
      ) : null}
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {found.hits.length > 0 ? (
          <GroupedSection key="hits" separated>
            {found.hits.map((hit) => {
              const screen = pluginSearchHitScreen(config, hit);
              return (
                <GroupedRow
                  key={hit.key}
                  title={hit.title}
                  subtitle={screen?.title ?? hit.page.title}
                  chevron
                  onPress={() =>
                    screen
                      ? openPluginScreen(navigation, screen.target, true)
                      : navigation.push(
                          PLUGIN_RUNTIME_ROUTES["navigation.page"],
                          navigationPageRouteParams(hit.target),
                        )
                  }
                />
              );
            })}
          </GroupedSection>
        ) : !mount ? (
          <ListMessage
            key="none"
            icon="magnifyingglass"
            title={m(msg("No plugin searches here"))}
            detail={m(msg("None of the plugins this environment runs can search this project."))}
          />
        ) : !sent ? null : found.failed ? (
          <ListMessage
            key="failed"
            icon="exclamationmark.triangle"
            title={m(
              msg`${{ name: label }} couldn't load. Check that the plugin is running and try again.`,
            )}
          />
        ) : found.pending ? (
          <ListMessage key="waiting" icon="magnifyingglass" title={m(msg("Searching…"))} />
        ) : (
          <ListMessage
            key="empty"
            icon="magnifyingglass"
            title={m(msg("No matches"))}
            detail={found.emptyMessages[0] ?? m(msg("No plugin found anything for this search."))}
          />
        )}
      </ScrollPage>
    </View>
  );
}
