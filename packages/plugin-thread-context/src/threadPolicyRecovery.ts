import type { ThreadPolicySelection } from "@t3tools/contracts";
import type {
  FeatureScope,
  FeatureThreadPolicyRebindRequest,
} from "@t3tools/plugin-api/feature-client";

interface PendingPolicyChange {
  readonly request: FeatureThreadPolicyRebindRequest;
  readonly recoveryRequired: boolean;
}

const keyOf = (scope: FeatureScope) =>
  JSON.stringify([scope.environmentId, scope.projectId, scope.threadId]);

function freezeValue(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const nested of Object.values(value)) freezeValue(nested);
  Object.freeze(value);
}

export function createThreadPolicyRecovery(createId: () => string) {
  const pending = new Map<string, PendingPolicyChange>();
  return {
    get: (scope: FeatureScope) => pending.get(keyOf(scope)),
    begin: (
      scope: FeatureScope,
      expectedBindingRevision: number,
      selection: ThreadPolicySelection,
    ): PendingPolicyChange | null => {
      const key = keyOf(scope);
      const existing = pending.get(key);
      if (existing !== undefined) return existing;
      if (pending.size >= 128) return null;
      const request = structuredClone({
        scope,
        commandId: createId(),
        expectedBindingRevision,
        selection,
      });
      freezeValue(request);
      const attempt = { request, recoveryRequired: true };
      pending.set(key, attempt);
      return attempt;
    },
    dispatched: (request: FeatureThreadPolicyRebindRequest) => {
      const key = keyOf(request.scope);
      if (pending.get(key)?.request === request)
        pending.set(key, { request, recoveryRequired: true });
    },
    missing: (request: FeatureThreadPolicyRebindRequest) => {
      const key = keyOf(request.scope);
      if (pending.get(key)?.request === request)
        pending.set(key, { request, recoveryRequired: false });
    },
    settle: (request: FeatureThreadPolicyRebindRequest) => {
      const key = keyOf(request.scope);
      if (pending.get(key)?.request === request) pending.delete(key);
    },
    settleMutation: (
      request: FeatureThreadPolicyRebindRequest,
      retrying: boolean,
      result: { readonly ok: true } | { readonly ok: false; readonly uncertain: boolean },
    ) => {
      const key = keyOf(request.scope);
      if (pending.get(key)?.request === request && (result.ok || (!retrying && !result.uncertain)))
        pending.delete(key);
    },
  };
}
