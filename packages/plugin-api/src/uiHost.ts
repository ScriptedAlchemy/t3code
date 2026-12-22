import { createContext, createElement, useContext, type ReactNode } from "react";

import type { WorkspaceResource } from "./activity.ts";
import type { PluginPageScope } from "./ui.ts";
import type {
  OpenWorkspaceSource,
  PluginProjectNavigation,
  WorkspacePanelProps,
  WorkspaceSourceResult,
} from "./workspace.ts";

export interface PluginActions {
  /** Opens a file of this project, or of one listed by `usePluginProjectNavigation`. */
  readonly openSource?: OpenWorkspaceSource | undefined;
  /** Opens a pending request. `projectId` names its project when that is not the surface's own. */
  readonly openRuntimeRequest: (
    request: Extract<WorkspaceResource, { kind: "runtime-request" }>,
  ) => Promise<WorkspaceSourceResult>;
}

/** What one mounted plugin surface may use. The host builds it from that surface's own props. */
export interface PluginHostSurface {
  readonly scope: PluginPageScope;
  readonly projectNavigation?: PluginProjectNavigation | undefined;
  readonly actions?: PluginActions | undefined;
  readonly presentation?: object | undefined;
}

const PluginHostContext = createContext<PluginHostSurface | null>(null);

/**
 * For the host. Null ends the surface, so host content drawn inside one plugin's surface cannot
 * lend its scope to another plugin's contributions.
 */
export function PluginHostProvider(props: {
  readonly surface: PluginHostSurface | null;
  readonly children?: ReactNode;
}) {
  return createElement(PluginHostContext, { value: props.surface }, props.children);
}

function usePluginHostSurface(hook: string): PluginHostSurface {
  const surface = useContext(PluginHostContext);
  if (surface === null)
    throw new Error(`${hook} must be called inside a plugin page, settings page or panel.`);
  return surface;
}

/** The environment, project and thread of the surface that contains the calling component. */
export function usePluginScope(): PluginPageScope {
  return usePluginHostSurface("usePluginScope").scope;
}

/** Undefined on a surface without a project, or without permission to read projects. */
export function usePluginProjectNavigation(): PluginProjectNavigation | undefined {
  return usePluginHostSurface("usePluginProjectNavigation").projectNavigation;
}

/** Undefined on a surface that cannot open sources or requests. */
export function usePluginActions(): PluginActions | undefined {
  return usePluginHostSurface("usePluginActions").actions;
}

/** The same identity as the `presentation` prop. */
export function usePluginPresentation(): object | undefined {
  return usePluginHostSurface("usePluginPresentation").presentation;
}

export function panelHostSurface(panel: WorkspacePanelProps): PluginHostSurface {
  const { actions } = panel;
  return Object.freeze({
    scope: panel.scope,
    projectNavigation: panel.projectNavigation,
    actions: Object.freeze({
      openSource: actions.openSource,
      openRuntimeRequest: async (request) => {
        const opened = actions.openResource(request);
        return opened.status === "pending" ? opened.result : opened;
      },
    } satisfies PluginActions),
    get presentation() {
      return panel.presentation;
    },
  } satisfies PluginHostSurface);
}
