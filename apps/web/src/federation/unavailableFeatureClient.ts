import type { FeatureClient } from "@t3tools/plugin-api/feature-client";

const unavailable = { available: false, code: "unavailable" } as const;
const failed = { ok: false, code: "unavailable", retryable: false } as const;
const refused = { ...failed, uncertain: false } as const;

/** For contributions mounted without a thread, where no feature request has an owner. */
export const unavailableFeatureClient: FeatureClient = {
  availability: () => unavailable,
  invoke: async () => failed,
  subscriptionAvailability: () => unavailable,
  watch: async () => failed,
  projectCollectionAvailability: () => unavailable,
  watchProjectCollection: async () => failed,
  commandAvailability: () => unavailable,
  command: async (_identity, _domainId, _command, _input, { commandId }) => ({
    ...refused,
    commandId,
  }),
  threadPolicy: {
    availability: () => unavailable,
    read: async () => refused,
    rebind: async () => refused,
    recover: async () => refused,
  },
};
