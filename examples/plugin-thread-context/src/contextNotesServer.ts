import { notes } from "./contextSources.ts";
import { createSource } from "./contextServer.ts";
export { runtimeIdentity } from "./contextServer.ts";

export const featurePlugin = createSource(
  notes,
  "Project note",
  "Prefer small changes that keep existing behavior.",
);
