import { createPluginScreenAtoms } from "@t3tools/client-runtime/pluginCatalog/screens";

import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";

export const pluginScreenView = createPluginScreenAtoms(connectionAtomRuntime, randomUUID);
