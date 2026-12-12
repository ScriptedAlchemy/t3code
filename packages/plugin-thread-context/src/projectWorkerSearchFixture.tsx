import type { PluginPageProps, UiPlugin } from "@t3tools/plugin-api/ui";
import * as Schema from "effect/Schema";
import { ProjectIndex, projectIndexRead, projectWorkerIdentity } from "./projectWorkerMetadata.ts";

const pageId = `${projectWorkerIdentity.pluginId}/details`;

const decodeIndex = Schema.decodeUnknownSync(ProjectIndex);

function IndexEntry({ resultKey }: PluginPageProps) {
  return <output data-testid="selected-project-entry">{resultKey}</output>;
}

export const uiPlugin = {
  ...projectWorkerIdentity,
  target: "web",
  contributions: [
    { kind: "navigation.page", localId: "details", Component: IndexEntry },
    {
      kind: "search.source",
      localId: "index",
      search: async ({ query, invoke, limit }) => {
        const response = await invoke(projectIndexRead, {});
        if (!response.ok || !response.value.record) return { results: [] };
        const index = decodeIndex(response.value.record.value);
        return {
          results: index.text
            .split("\n")
            .filter((key) => key.includes(query))
            .slice(0, limit)
            .map((key) => ({
              id: key,
              title: key,
              destination: { pageId, resultKey: key },
            })),
        };
      },
    },
  ],
} satisfies UiPlugin;
