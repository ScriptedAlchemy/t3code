import { useAtomValue } from "@effect/atom-react";
import {
  pluginSidebarEntries,
  type PluginSidebarEntry,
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
import { openPluginScreen } from "../settings/openPluginScreen.ts";
import { PLUGIN_ICON } from "../settings/PluginIcon.tsx";

type ProjectMenuScope = HomeProjectScope | EnvironmentId | "all" | null;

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
    const byEnvironment = new Map<EnvironmentId, Array<(typeof members)[number]>>();
    for (const member of members)
      byEnvironment.set(member.environmentId, [
        ...(byEnvironment.get(member.environmentId) ?? []),
        member,
      ]);
    return pluginSidebarEntries(
      Array.from(byEnvironment, ([environmentId, group]) => {
        const owner = get(environmentPresentations.presentationAtom(environmentId));
        if (owner?.connection.phase !== "connected" || !owner.entry.enabled) return null;
        const { serverConfig } = owner;
        return {
          environmentId,
          environmentLabel: owner.entry.target.label,
          config: serverConfig,
          members: group.map(({ project }) =>
            project && !isScratchProject(project, serverConfig?.scratchWorkspaceRoot)
              ? project
              : null,
          ),
        };
      }).filter((scope) => scope !== null),
    );
  }).pipe(Atom.withEquality<ReadonlyArray<PluginSidebarEntry>>(Equal.equals));
}

export function useProjectPluginActions(scope: ProjectMenuScope): ReadonlyArray<MenuItem> {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const entries = useAtomValue(useMemo(() => projectMenuEntriesAtom(scope), [scope]));
  return entries.map(({ target, view, ...item }) => ({
    ...item,
    icon: PLUGIN_ICON,
    onPress: () => openPluginScreen(navigation, target, view),
  }));
}
