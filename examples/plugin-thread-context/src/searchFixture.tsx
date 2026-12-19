import type { PluginPageProps, UiPlugin } from "@t3tools/plugin-api/ui";
import { threadContextIdentity } from "./identity.ts";
import { threadContextOperation } from "./operation.ts";

const pageId = `${threadContextIdentity.pluginId}/details`;

function LookupResult({ resultKey }: PluginPageProps) {
  return <output data-testid="selected-lookup-result">{resultKey}</output>;
}

export const uiPlugin = {
  ...threadContextIdentity,
  target: "web",
  contributions: [
    { kind: "navigation.page", localId: "details", Component: LookupResult },
    {
      kind: "search.source",
      localId: "lookup",
      search: async ({ query, invoke }) => {
        if (query !== "lookup") return { results: [] };
        const response = await invoke(threadContextOperation, {});
        if (!response.ok) return { results: [] };
        return {
          results: [response.value.projectTitle, response.value.threadTitle].map((key) => ({
            id: key,
            title: `Lookup ${key}`,
            destination: { pageId, resultKey: key },
          })),
        };
      },
    },
  ],
} satisfies UiPlugin;
