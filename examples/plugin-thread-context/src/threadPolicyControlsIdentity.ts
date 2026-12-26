import type { ThreadPolicySelection } from "@t3tools/contracts/threadPolicy";

export const controlsIdentity = {
  pluginId: "t3/thread-policy-controls",
  releaseId: "thread-policy-controls-v1",
  hostApiVersion: "1",
} as const;

export const reviewSelection = {
  kind: { pluginId: controlsIdentity.pluginId, localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { label: "Scoped review", filters: { includeDrafts: false, limit: 3 } },
} as const satisfies ThreadPolicySelection;
