import { createPluginGenerationAtoms } from "@t3tools/client-runtime/pluginGeneration";
import { connectionAtomRuntime } from "../connection/runtime";

export const pluginGeneration = createPluginGenerationAtoms(connectionAtomRuntime);
