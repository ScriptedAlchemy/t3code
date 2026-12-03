import { createContext, useContext } from "react";
import type { ActivityScope, WorkspaceResource } from "@t3tools/plugin-api/ui";

import type { createWorkspaceObservationOwner } from "./workspaceObservations";

export interface WorkspaceHost {
  readonly scope: ActivityScope;
  readonly connection: object | null;
  readonly canCapture: boolean;
  readonly canReadFiles: boolean;
  readonly canReadScreens: boolean;
  readonly captures: ReturnType<typeof createWorkspaceObservationOwner>;
  readonly resourceAllowed: (resource: WorkspaceResource) => boolean;
}

export const WorkspaceHostContext = createContext<WorkspaceHost | null>(null);

export function useWorkspaceHost(): WorkspaceHost {
  const host = useContext(WorkspaceHostContext);
  if (!host) throw new Error("Workspace resource view is outside its host panel");
  return host;
}
