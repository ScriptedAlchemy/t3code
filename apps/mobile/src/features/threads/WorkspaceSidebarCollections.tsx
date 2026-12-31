import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { WORKSPACE_SIDEBAR } from "../plugins/runtimeRoutes";
import { SidebarCollectionPages } from "./SidebarCollectionPages";

/** The sidebar collections the workspace sidebar runs beside its thread list: its declared placement. */
export function WorkspaceSidebarCollections(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}) {
  return (
    <SidebarCollectionPages environmentIds={props.environmentIds} placement={WORKSPACE_SIDEBAR} />
  );
}
