import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { controlsIdentity, reviewSelection } from "./threadPolicyControlsIdentity.ts";

export { reviewSelection };

const chat = { type: "builtin", localId: "chat", contractVersion: "1" } as const;

export function threadPolicyControlsRelease(nodeEntry: string) {
  return {
    format: 29,
    ...featureHostCompatibility,
    ...controlsIdentity,
    threadKinds: [
      {
        localId: reviewSelection.kind.localId,
        contractVersion: reviewSelection.kind.contractVersion,
        configVersion: reviewSelection.configVersion,
        routing: chat,
        continuation: chat,
      },
    ],
    operations: [],
    contributions: [{ localId: "policy", kind: "toolbar", order: 46 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature" },
      web: { entry: "/federation/thread-policy-web/mf-manifest.json", expose: "./controls" },
    },
  } as const satisfies FeaturePluginRelease;
}
