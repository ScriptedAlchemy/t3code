import type { PluginPageProps, PluginSearch, UiPlugin } from "@t3tools/plugin-api/ui";
import { threadContextPagesIdentity } from "./identity.ts";
import { threadContextOperation } from "./operation.ts";

const guideId = `${threadContextPagesIdentity.pluginId}/guide`;
const preferencesId = `${threadContextPagesIdentity.pluginId}/preferences`;

function Scope({ scope }: Pick<PluginPageProps, "scope">) {
  return (
    <p>{[scope.environmentId, scope.projectId, scope.threadId].filter(Boolean).join(" / ")}</p>
  );
}

function Guide({ scope, openPluginView }: PluginPageProps) {
  return (
    <>
      <h1>Context guide</h1>
      <Scope scope={scope} />
      <button type="button" onClick={() => void openPluginView(preferencesId)}>
        Open preferences
      </button>
    </>
  );
}

function Preferences({ scope, settings, resultKey, openPluginView }: PluginPageProps) {
  return (
    <>
      <h1>Context preferences</h1>
      <Scope scope={scope} />
      {resultKey && <p>Selected {resultKey}</p>}
      <label>
        <input
          type="checkbox"
          checked={settings?.get("labels")?.value === true}
          onChange={(event) => void settings?.set("labels", event.currentTarget.checked)}
        />
        Show context labels
      </label>
      <button type="button" onClick={() => void openPluginView(guideId)}>
        Back to guide
      </button>
    </>
  );
}

const search: PluginSearch = async ({ query, cursor, invoke }) => {
  if (query !== "lookup") return { results: [] };
  const context = await invoke(threadContextOperation, {});
  if (!context.ok) return { results: [] };
  const { projectTitle, threadTitle } = context.value;
  const key = cursor === "thread" ? "thread" : "project";
  return {
    results: [
      {
        id: key,
        title: `Lookup ${key === "thread" ? threadTitle : projectTitle}`,
        destination: { pageId: preferencesId, resultKey: `labels:${key}` },
      },
    ],
    ...(key === "project" && { nextCursor: "thread" }),
  };
};

export const uiPlugin = {
  ...threadContextPagesIdentity,
  target: "web",
  contributions: [
    { localId: "guide", kind: "navigation.page", Component: Guide },
    { localId: "preferences", kind: "settings.page", Component: Preferences },
    { localId: "find", kind: "search.source", search },
  ],
} satisfies UiPlugin;
