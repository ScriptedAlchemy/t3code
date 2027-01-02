import { orderPinnedEnvironmentsFirst } from "@t3tools/client-runtime/state/presentation";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import { mSource, msg, useGT } from "gt-react-native";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import type { MessageResolver } from "../../i18n/messages";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { sortHomeProjectScopes, type HomeProjectScope } from "./homeThreadList";
import { useProjectPluginActions } from "./useProjectPluginActions";

export interface HomeListFilterMenuEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly icon: (typeof ENVIRONMENT_MACHINE_SYMBOLS)[EnvironmentMachineKind];
}

export function homeListFilterEnvironments(
  environments: ReadonlyArray<WorkspaceEnvironment>,
  machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>,
) {
  return orderPinnedEnvironmentsFirst(
    Arr.sort(
      environments
        .filter((environment) => environment.isEnabled)
        .map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.environmentLabel,
          icon: ENVIRONMENT_MACHINE_SYMBOLS[
            machineByEnvironmentId.get(environment.environmentId) ?? "server"
          ],
          connectionState: environment.connectionState,
          isPinned: environment.isPinned,
        })),
      Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
    ),
    (environment) => environment.isPinned,
  );
}

export function useHomeProjectMenu(props: {
  readonly scopes: ReadonlyArray<HomeProjectScope>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProject: HomeProjectScope | null;
  readonly onProjectChange: (projectKey: string | null) => void;
}): AppBarMenuItem[] {
  const gt = useGT();
  const { scopes, threads, selectedProject, selectedEnvironmentId, onProjectChange } = props;
  const actions = useProjectPluginActions(selectedProject, selectedEnvironmentId);
  const projects = pickableProjectGroups(
    sortHomeProjectScopes({ scopes, threads, pendingTasks: [], projectSortOrder: "updated_at" }),
  );
  return [
    ...actions,
    {
      id: "project:all",
      title: gt`All projects`,
      selected: selectedProject === null,
      onPress: () => onProjectChange(null),
    },
    ...projects.map((project) => ({
      id: `project:${project.key}`,
      title: project.title,
      ...(project.offline ? { subtitle: gt({ context: "connection status" })`Offline` } : {}),
      selected: selectedProject?.key === project.key,
      onPress: () => onProjectChange(project.key),
    })),
  ];
}

export function buildHomeListFilterMenuItems(
  props: {
    readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
    readonly projectMenu: ReadonlyArray<AppBarMenuItem>;
    readonly selectedEnvironmentId: EnvironmentId | null;
    readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
    readonly onSelectThreads?: () => void;
  },
  resolve: MessageResolver = mSource,
): AppBarMenuItem[] {
  const items: AppBarMenuItem[] = [
    ...(props.onSelectThreads
      ? [
          {
            id: "select-threads",
            title: resolve(msg("Select threads")),
            icon: "checkmark.circle",
            onPress: props.onSelectThreads,
          },
        ]
      : []),
    {
      id: "environment",
      title: resolve(msg({ context: "filter menu heading" })`Environment`),
      items: [
        {
          id: "all-environments",
          title: resolve(msg("All environments")),
          selected: props.selectedEnvironmentId === null,
          onPress: () => props.onEnvironmentChange(null),
        },
        ...props.environments.map((environment) => ({
          id: `environment:${environment.environmentId}`,
          title: environment.label,
          icon: environment.icon,
          selected: props.selectedEnvironmentId === environment.environmentId,
          onPress: () => props.onEnvironmentChange(environment.environmentId),
        })),
      ],
    },
  ];

  if (props.projectMenu.length > 1) {
    items.push({
      id: "project",
      title: resolve(msg({ context: "filter menu heading" })`Project`),
      items: props.projectMenu,
    });
  }

  return items;
}
