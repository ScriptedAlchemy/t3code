import { createProjectCodeAtoms } from "@t3tools/client-runtime/projectCode";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const projectCode = createProjectCodeAtoms(connectionAtomRuntime);
