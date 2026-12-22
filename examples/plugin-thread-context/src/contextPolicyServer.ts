import { policy } from "./contextSources.ts";
import { createSource } from "./contextServer.ts";
export { runtimeIdentity } from "./contextServer.ts";

export const featurePlugin = createSource(
  policy,
  "Project policy",
  "Keep repository changes confined to the active project.",
);
