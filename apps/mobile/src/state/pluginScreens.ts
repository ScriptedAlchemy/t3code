import {
  createPluginScreenAtoms,
  createPluginScreenChange,
} from "@t3tools/client-runtime/pluginCatalog/screens";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";

export const pluginScreenView = createPluginScreenAtoms(connectionAtomRuntime, uuidv4);
export const pluginScreenChange = createPluginScreenChange(connectionAtomRuntime, uuidv4);
