// settingsPage.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { FeatureInvocationScope } from "@t3tools/plugin-api/feature-client";

/** The environment, project and thread a runtime page's feature client is bound to. */
export interface FeatureOwner {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

/** Whether a client bound to `owner` may name `scope`. A panel reaches its project, not others. */
export function ownsFeatureScope(owner: FeatureOwner, scope: FeatureInvocationScope): boolean {
  if (scope.environmentId !== owner.environmentId) return false;
  if ("type" in scope && scope.type === "environment")
    return !("projectId" in scope) && !("threadId" in scope);
  const sameProject =
    owner.projectId !== null && "projectId" in scope && scope.projectId === owner.projectId;
  if ("type" in scope && scope.type === "project") return sameProject && !("threadId" in scope);
  return (
    sameProject &&
    owner.threadId !== null &&
    "threadId" in scope &&
    scope.threadId === owner.threadId &&
    (!("type" in scope) || scope.type === undefined || scope.type === "thread")
  );
}

/** Whether a client bound to `owner` may name `scope` for a project or thread read. */
export function ownsFeatureReadScope(owner: FeatureOwner, scope: FeatureInvocationScope): boolean {
  return !("type" in scope && scope.type === "environment") && ownsFeatureScope(owner, scope);
}

/** Whether `scope` is exactly the owner's thread. Live domain subscriptions are thread-scoped. */
export function ownsFeatureThread(owner: FeatureOwner, scope: FeatureInvocationScope): boolean {
  return "threadId" in scope && ownsFeatureReadScope(owner, scope);
}
