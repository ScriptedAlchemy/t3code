import { useAtomValue } from "@effect/atom-react";
import { StackActions } from "@react-navigation/native";
import {
  pluginSidebarEntries,
  type PluginSidebarScope,
} from "@t3tools/client-runtime/pluginCatalog/screens";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { serverEnvironment } from "../../state/server";
import { workspaceConnections } from "../../state/workspace";
import type { HomeProjectScope } from "./homeThreadList";

const projectPluginEntries = Atom.family(
  ({
    projects,
    selectedEnvironmentId,
  }: {
    readonly projects: HomeProjectScope["projects"] | null;
    readonly selectedEnvironmentId: EnvironmentId | null;
  }) =>
    Atom.make((get) => {
      const scopes: PluginSidebarScope[] = [];
      for (const environment of get(workspaceConnections.environmentsAtom)) {
        const { environmentId, environmentLabel } = environment;
        if (
          !environment.isEnabled ||
          environment.connectionState !== "connected" ||
          (selectedEnvironmentId !== null && selectedEnvironmentId !== environmentId)
        )
          continue;
        const members = projects?.filter(
          (project) => project.environmentId === environmentId && isPickableProjectMember(project),
        ) ?? [null];
        if (members.length === 0) continue;
        scopes.push({
          environmentId,
          environmentLabel,
          config: get(serverEnvironment.configValueAtom(environmentId)),
          members: members.map((member) => (member && !member.isScratch ? member : null)),
        });
      }
      return pluginSidebarEntries(scopes);
    }).pipe(Atom.withEquality(Equal.equals)),
);

export function useProjectPluginActions(
  scope: HomeProjectScope | null,
  selectedEnvironmentId: EnvironmentId | null = null,
) {
  const entries = useAtomValue(
    projectPluginEntries({ projects: scope?.projects ?? null, selectedEnvironmentId }),
  );
  return entries.map(({ id, title, subtitle, target }) => ({
    id,
    title,
    subtitle,
    icon: "puzzlepiece.extension",
    // The iOS sidebar has an independent stack that cannot push app pages.
    onPress: () =>
      rootNavigationRef.dispatch({
        ...StackActions.push("SettingsPluginScreen", target),
        target: rootNavigationRef.getRootState()?.key,
      }),
  }));
}
