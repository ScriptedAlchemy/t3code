import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

export interface RegisteredSurface {
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly instanceId: number;
}

export const sameRegistration = (a: RegisteredSurface, b: RegisteredSurface) =>
  a.pluginId === b.pluginId && a.releaseId === b.releaseId && a.instanceId === b.instanceId;

/** Whether this page, workspace panel or screen view still runs as the load that registered it. */
export function isRegistered(registry: ComposerUiRegistry, surface: RegisteredSurface): boolean {
  const { pages, workspacePanels, screenViews } = registry.getSnapshot();
  return [pages, workspacePanels, screenViews].some((surfaces) =>
    surfaces.some((entry) => entry.id === surface.id && sameRegistration(entry, surface)),
  );
}
