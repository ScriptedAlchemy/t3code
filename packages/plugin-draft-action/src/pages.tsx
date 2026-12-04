import type { PluginPageProps, UiPlugin } from "@t3tools/plugin-api/ui";

const owner = "t3/draft-pages-fixture";

function Guide({ scope, openPluginView }: PluginPageProps) {
  return (
    <section>
      <h1>Draft validation guide</h1>
      <p>Remove the [fixture-block] marker before submitting a fixture draft.</p>
      {scope.threadId && <p>Thread {scope.threadId}</p>}
      <button type="button" onClick={() => void openPluginView(owner + "/preferences")}>
        Draft guide preferences
      </button>
    </section>
  );
}

function Preferences({ settings }: PluginPageProps) {
  const example = settings?.get("showExample");
  return (
    <section>
      <h1>Draft guide preferences</h1>
      <label>
        <input
          type="checkbox"
          checked={example?.value === true}
          disabled={!example}
          onChange={(event) => void settings?.set("showExample", event.target.checked)}
        />
        Show draft example
      </label>
      <button
        type="button"
        disabled={!example || example.source === "default"}
        onClick={() => void settings?.reset("showExample")}
      >
        Reset draft example
      </button>
      {example?.value === true && <p>Example draft: Update the release notes.</p>}
    </section>
  );
}

export const uiPlugin = {
  pluginId: owner,
  releaseId: "v1",
  hostApiVersion: "1",
  target: "web",
  contributions: [
    { localId: "guide", kind: "navigation.page", Component: Guide },
    { localId: "preferences", kind: "settings.page", Component: Preferences },
    {
      localId: "search",
      kind: "search.source",
      search: async ({ query, signal }) => {
        signal.throwIfAborted();
        return {
          results: /blocked|validation/i.test(query)
            ? [{ id: "blocked", title: "Remove a blocked draft marker", pageId: owner + "/guide" }]
            : [],
        };
      },
    },
  ],
} satisfies UiPlugin;
