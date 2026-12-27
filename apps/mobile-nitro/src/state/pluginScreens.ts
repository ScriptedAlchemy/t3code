import { createPluginScreenAtoms } from "@t3tools/client-runtime/pluginCatalog/screens";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";

export const pluginScreenView = createPluginScreenAtoms(connectionAtomRuntime, randomUUID);
