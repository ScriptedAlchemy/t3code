import { createWorkspaceActivityAtoms } from "@t3tools/client-runtime/state/workspace-activity";

import { environmentThreadDetails } from "./threads";

export const workspaceActivityAtom = createWorkspaceActivityAtoms(environmentThreadDetails);
