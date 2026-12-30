import { useAtomValue } from "@effect/atom-react";
import {
  pluginScreenEntries,
  type PluginScreenEntry,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { useMemo } from "react";

import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { connectedEnvironmentIdsAtom } from "../../state/threadList.ts";
import type { MenuItem } from "../../ui/NavigationBar.tsx";
import { PLUGIN_ICON } from "../settings/PluginIcon.tsx";

type ProjectMenuScope = HomeProjectScope | EnvironmentId | "all" | null;
type ProjectMenuEntry = PluginScreenEntry & { readonly subtitle: string };

function projectMenuEntriesAtom(scope: ProjectMenuScope) {
  return Atom.make((get) => {
    if (scope === null) return [];
    const members =
      typeof scope === "string"
        ? (scope === "all" ? get(connectedEnvironmentIdsAtom) : [scope]).map((environmentId) => ({
            environmentId,
            project: null,
          }))
        : scope.projects.filter(isPickableProjectMember).map((project) => ({
            environmentId: project.environmentId,
            project,
          }));
    const entries = new Map<string, ProjectMenuEntry>();
    for (const { environmentId, project } of members) {
      const owner = get(environmentPresentations.presentationAtom(environmentId));
      if (owner?.connection.phase !== "connected" || !owner.entry.enabled) continue;
      const { serverConfig } = owner;
      const projectId =
        project && !isScratchProject(project, serverConfig?.scratchWorkspaceRoot)
          ? project.id
          : null;
      const screens = pluginScreenEntries(serverConfig, "sidebar", { environmentId, projectId });
      const label = owner.entry.target.label;
      for (const entry of screens) {
        const subtitle =
          project && entry.target.projectId !== undefined
            ? `${label} · ${members.length > 1 ? project.workspaceRoot : project.title}`
            : label;
        entries.set(entry.id, { ...entry, subtitle });
      }
    }
    return [...entries.values()];
  }).pipe(Atom.withEquality<ReadonlyArray<ProjectMenuEntry>>(Equal.equals));
}

export function useProjectPluginActions(scope: ProjectMenuScope): ReadonlyArray<MenuItem> {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const entries = useAtomValue(useMemo(() => projectMenuEntriesAtom(scope), [scope]));
  return entries.map(({ target, ...item }) => ({
    ...item,
    icon: PLUGIN_ICON,
    onPress: () => navigation.push("PluginView", target),
  }));
}
