import { WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createPluginPreviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    watch: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugin-preview:watch",
      tag: WS_METHODS.pluginsPreviewWatch,
      idleTtlMs: 0,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-preview:stop",
      tag: WS_METHODS.pluginsPreviewStop,
    }),
  };
}
