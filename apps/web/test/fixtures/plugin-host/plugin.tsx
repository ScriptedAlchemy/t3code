import * as T3 from "@t3tools/plugin-api/ui";
import { useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";

import { record, recordPanel } from "./probe";

const none: ReadonlyArray<T3.PluginProjectDestination> = [];

function Probe({ plugin }: { readonly plugin: string }) {
  const scope = T3.usePluginScope();
  const navigation = T3.usePluginProjectNavigation();
  const actions = T3.usePluginActions();
  record(`${plugin}:nested`, {
    scope,
    navigation,
    actions,
    presentation: T3.usePluginPresentation(),
  });
  const projects = useSyncExternalStore(
    (listener) => navigation?.subscribe(listener) ?? (() => {}),
    () => navigation?.getSnapshot() ?? none,
  );
  return (
    <p>
      {plugin} nested in {scope.projectId} sees {projects.map(({ label }) => label).join(", ")}
    </p>
  );
}

/** False on a host that predates the hooks. */
export const hasHostHooks = "usePluginScope" in T3;

/** No surface prop reaches a probe: whatever the probes read came from the host. */
export function definePlugin(plugin: string, Child?: ComponentType<{ readonly plugin: string }>) {
  function Scene({ children }: { readonly children?: ReactNode }) {
    const [visits, setVisits] = useState(0);
    return (
      <section>
        <button type="button" onClick={() => setVisits(visits + 1)}>
          {plugin} visits {visits}
        </button>
        <Probe plugin={plugin} />
        {Child && <Child plugin={plugin} />}
        {children}
      </section>
    );
  }

  function Panel(props: T3.WorkspacePanelProps) {
    const { parts, scope } = props;
    recordPanel(props);
    const [viewing, setViewing] = useState(false);
    return (
      <Scene>
        <button type="button" onClick={() => setViewing(true)}>
          {plugin} view file
        </button>
        {viewing && (
          <parts.ResourceView
            resource={{
              kind: "file",
              environmentId: scope.environmentId,
              threadId: scope.threadId,
              path: "src/main.ts",
            }}
          />
        )}
      </Scene>
    );
  }

  return {
    pluginId: `example/${plugin}`,
    releaseId: "v1",
    hostApiVersion: process.env.FIXTURE_HOST_API!,
    target: "web",
    contributions: [
      // The page ignores its props, so everything below it depends on the hooks.
      {
        kind: "navigation.page",
        localId: "page",
        retainAcrossProjects: true,
        Component: () => <Scene />,
      },
      { kind: "workspace.panel", localId: "panel", Component: Panel },
      { kind: "settings.page", localId: "settings", Component: () => <Scene /> },
      {
        kind: "view.contribution",
        localId: "file",
        surface: "file.preview",
        Component: () => <Probe plugin={`${plugin} view`} />,
      },
    ],
  } satisfies T3.UiPlugin;
}
