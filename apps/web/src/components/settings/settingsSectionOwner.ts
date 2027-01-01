import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

/**
 * The owner a settings section binds its plugin views to: the one environment or project the page
 * edits. A page bound to the device, or editing several targets, has none, so it shows no views.
 */
export function settingsSectionOwner(
  context: {
    readonly deviceOnly: boolean;
    readonly targets: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId | null;
    }>;
  } | null,
): { readonly environmentId: EnvironmentId; readonly projectId: ProjectId | null } | null {
  const target =
    context && !context.deviceOnly && context.targets.length === 1 ? context.targets[0]! : null;
  return target ? { environmentId: target.environmentId, projectId: target.projectId } : null;
}
