import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { SearchMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { startQuery } from "@t3tools/client-runtime/pluginRuntime/search-rules";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginSearchResult } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { queryPluginSource } from "../components/plugins/queryPluginSource";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onQuery">;

/**
 * Runs the admitted releases' search sources for each query the host sends, through web's own
 * search and the host's feature bridge. A newer query aborts the older one: its reads are
 * cancelled at the host and its late pages are never posted. Returns a function that stops
 * listening and cancels the current query.
 */
export function startRuntimeSearch(
  bridge: Bridge,
  mount: SearchMount,
  registry: Pick<ComposerUiRegistry, "getSnapshot">,
) {
  const features = createBridgedFeatureClient(bridge, mount.feature);
  const { environmentId, projectId, threadId } = mount.scope;
  let controller: AbortController | null = null;
  const stop = bridge.onQuery(({ seq, query }) => {
    startQuery(controller, (previous) => previous.abort());
    controller = null;
    if (!query.trim()) return;
    const current = new AbortController();
    controller = current;
    const sources = registry
      .getSnapshot()
      .searchSources.filter((source) =>
        mount.admitted.some(
          (release) =>
            release.pluginId === source.pluginId && release.releaseId === source.releaseId,
        ),
      );
    for (const source of sources) {
      // A reloaded release is a new instance; the old one's pages no longer answer.
      const live = () =>
        !current.signal.aborted &&
        registry
          .getSnapshot()
          .searchSources.some(
            (active) => active.id === source.id && active.instanceId === source.instanceId,
          );
      const post = (
        results: readonly PluginSearchResult[],
        done: boolean,
        emptyMessage?: string,
      ) => {
        if (!live()) return;
        bridge.post({
          _tag: "searchResults",
          seq,
          sourceId: source.id,
          results: results.flatMap((result) => {
            const pageId = result.destination?.pageId ?? result.pageId;
            // The protocol bounds IDs at 256 characters; a longer one would void the whole page.
            if (pageId === undefined || pageId.length > 256) return [];
            return [
              {
                id: result.id,
                title: result.title,
                pageId,
                ...(result.destination && { resultKey: result.destination.resultKey }),
              },
            ];
          }),
          done,
          ...(emptyMessage !== undefined && { emptyMessage }),
        });
      };
      const identity = {
        pluginId: source.pluginId,
        releaseId: source.releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
      };
      void queryPluginSource(
        source.search,
        query,
        mount.scope,
        current.signal,
        (page) => post(page, false),
        (operation, input, signal) =>
          features.invoke(identity, operation, input, {
            scope:
              operation.scope === "project"
                ? { type: "project", environmentId, projectId }
                : threadId === undefined
                  ? // A thread read without a thread; the host refuses it as out of scope.
                    { type: "project", environmentId, projectId }
                  : { environmentId, projectId, threadId },
            signal,
          }),
      ).then(
        (emptyMessage) => post([], true, emptyMessage),
        () => post([], true),
      );
    }
  });
  return () => {
    stop();
    controller?.abort();
    controller = null;
  };
}
