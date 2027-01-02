import { useRouter } from "@tanstack/react-router";
import {
  pluginScreenEntries,
  pluginScreenProjectId,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { RegisteredScreenView } from "@t3tools/plugin-api/ui-registry";

import { useUiCompositionValue } from "~/federation/uiComposition";
import { useProject } from "~/state/entities";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { openPluginScreen } from "./pluginScreenNavigation";

type ScreenContext = Parameters<typeof pluginScreenEntries>;

/** A project's screens that have a live view running here. Each is listed by its screen's title. */
export function screenViewEntries(
  config: ScreenContext[0],
  context: ScreenContext[2],
  views: ReadonlyArray<RegisteredScreenView>,
) {
  return pluginScreenEntries(config, "sidebar", context).flatMap(
    ({ title, description, target }) => {
      const view = views.find(
        (entry) =>
          entry.id === `${target.pluginId}/${target.screenId}` &&
          entry.releaseId === target.releaseId,
      );
      return view && target.projectId !== undefined
        ? [{ id: view.id, title, ...(description !== undefined && { description }), target }]
        : [];
    },
  );
}

/** What the right panel lists for the live views of its chat's project. */
export function useScreenViewActions(ref: ScopedProjectRef | null) {
  const router = useRouter();
  const views = useUiCompositionValue((snapshot) => snapshot.screenViews);
  const environmentId = ref?.environmentId ?? null;
  const project = useProject(ref);
  const environment = useEnvironment(environmentId);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const config = environment?.connection.phase === "connected" ? environment.serverConfig : null;
  const projectId = pluginScreenProjectId(project, config);
  if (!environmentId || !projectId || !canRead) return [];
  return screenViewEntries(config, { environmentId, projectId }, views).map(
    ({ id, title, target }) => ({ id, title, onOpen: () => openPluginScreen(target, router) }),
  );
}
