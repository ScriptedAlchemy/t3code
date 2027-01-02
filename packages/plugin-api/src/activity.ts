export interface ActivityScope {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
}

export interface ActivityActor {
  readonly id: string;
  readonly label: string;
  readonly environmentId: string;
  readonly sourceThreadId: string;
  readonly parentId?: string;
}

interface ResourceScope {
  readonly environmentId: string;
  readonly threadId: string;
}

export type WorkspaceResource = ResourceScope &
  (
    | {
        readonly kind: "file";
        readonly path: string;
        readonly line?: number;
        readonly sourceItemId?: string;
      }
    | {
        readonly kind: "diff";
        readonly itemId: string;
        readonly runId?: string;
        readonly path?: string;
      }
    | { readonly kind: "command"; readonly itemId: string }
    | { readonly kind: "url"; readonly url: string }
    | { readonly kind: "preview"; readonly tabId: string }
    | {
        readonly kind: "device";
        readonly hostId: string;
        readonly deviceId: string;
        readonly platform: "ios" | "android";
        readonly name: string;
      }
    | {
        readonly kind: "thread";
        readonly targetThreadId: string;
        /** For a recorded remote child of the panel's thread. The resource scope stays local. */
        readonly targetEnvironmentId?: string;
      }
    /** threadId is the canonical request owner, including requests from native child agents. */
    | {
        readonly kind: "runtime-request";
        readonly requestId: string;
        /** The owner's project when it is not the caller's. It must be listed for navigation. */
        readonly projectId?: string;
      }
    | {
        readonly kind: "pull-request";
        readonly repository: string;
        readonly number: number;
        readonly url: string;
        readonly projectId: string;
        readonly host?: string;
      }
    | { readonly kind: "activity"; readonly itemId: string }
  );

export interface ActivityEntry {
  readonly id: string;
  readonly itemId: string;
  readonly actorId: string;
  readonly runId: string | null;
  readonly kind:
    | "file_change"
    | "file_search"
    | "web_search"
    | "command_execution"
    | "dynamic_tool"
    | "subagent"
    | "checkpoint";
  readonly title: string;
  readonly status:
    | "idle"
    | "pending"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  readonly updatedAt: string;
  readonly targets: ReadonlyArray<WorkspaceResource>;
}

export interface ActivitySnapshot {
  readonly scope: ActivityScope;
  readonly status: "empty" | "cached" | "synchronizing" | "live" | "deleted";
  /** The selected thread's cursor when work last changed, not an ordering between environments. */
  readonly sequence: number;
  /** Bounded actor metadata. Real child threads keep the same identity in their own projection. */
  readonly actors: ReadonlyArray<ActivityActor>;
  /** Bounded work references, oldest first; source bodies are resolved separately by the host. */
  readonly entries: ReadonlyArray<ActivityEntry>;
  readonly truncated: boolean;
}

export interface ActivityController {
  readonly getSnapshot: () => ActivitySnapshot;
  readonly subscribe: (listener: () => void) => () => void;
}

export function workspaceResourceKey(resource: WorkspaceResource): string {
  const scope = [resource.environmentId, resource.threadId, resource.kind];
  switch (resource.kind) {
    case "file":
      return JSON.stringify([
        ...scope,
        resource.path,
        resource.line ?? null,
        resource.sourceItemId ?? null,
      ]);
    case "diff":
      return JSON.stringify([
        ...scope,
        resource.itemId,
        resource.runId ?? null,
        resource.path ?? null,
      ]);
    case "command":
    case "activity":
      return JSON.stringify([...scope, resource.itemId]);
    case "url":
      return JSON.stringify([...scope, resource.url]);
    case "preview":
      return JSON.stringify([...scope, resource.tabId]);
    case "device":
      return JSON.stringify([...scope, resource.hostId, resource.deviceId, resource.platform]);
    case "thread":
      return JSON.stringify(
        resource.targetEnvironmentId === undefined
          ? [...scope, resource.targetThreadId]
          : [...scope, resource.targetThreadId, resource.targetEnvironmentId],
      );
    case "runtime-request":
      return JSON.stringify([...scope, resource.requestId]);
    case "pull-request":
      return JSON.stringify([
        ...scope,
        resource.projectId,
        resource.host ?? null,
        resource.repository,
        resource.number,
        resource.url,
      ]);
  }
}

function freezeSnapshot(snapshot: ActivitySnapshot): ActivitySnapshot {
  return Object.freeze({
    ...snapshot,
    scope: Object.freeze({ ...snapshot.scope }),
    actors: Object.freeze(snapshot.actors.map((actor) => Object.freeze({ ...actor }))),
    entries: Object.freeze(
      snapshot.entries.map((entry) =>
        Object.freeze({
          ...entry,
          targets: Object.freeze(entry.targets.map((target) => Object.freeze({ ...target }))),
        }),
      ),
    ),
  });
}

function sameArray<T>(
  left: ReadonlyArray<T>,
  right: ReadonlyArray<T>,
  equal: (a: T, b: T) => boolean,
) {
  return left.length === right.length && left.every((value, index) => equal(value, right[index]!));
}

function sameVisibleWork(left: ActivitySnapshot, right: ActivitySnapshot): boolean {
  return (
    left.status === right.status &&
    left.truncated === right.truncated &&
    sameArray(
      left.actors,
      right.actors,
      (a, b) =>
        a.id === b.id &&
        a.label === b.label &&
        a.environmentId === b.environmentId &&
        a.sourceThreadId === b.sourceThreadId &&
        a.parentId === b.parentId,
    ) &&
    sameArray(
      left.entries,
      right.entries,
      (a, b) =>
        a.id === b.id &&
        a.itemId === b.itemId &&
        a.actorId === b.actorId &&
        a.runId === b.runId &&
        a.kind === b.kind &&
        a.title === b.title &&
        a.status === b.status &&
        a.updatedAt === b.updatedAt &&
        sameArray(
          a.targets,
          b.targets,
          (x, y) =>
            workspaceResourceKey(x) === workspaceResourceKey(y) &&
            (x.kind !== "device" || (y.kind === "device" && x.name === y.name)),
        ),
    )
  );
}

export function createActivityController(initialSnapshot: ActivitySnapshot) {
  let snapshot = freezeSnapshot(initialSnapshot);
  let active = true;
  const listeners = new Set<() => void>();
  const controller: ActivityController = Object.freeze({
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      if (!active) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
  return Object.freeze({
    controller,
    publish: (next: ActivitySnapshot) => {
      if (
        !active ||
        next.scope.environmentId !== snapshot.scope.environmentId ||
        next.scope.projectId !== snapshot.scope.projectId ||
        next.scope.threadId !== snapshot.scope.threadId
      )
        return false;
      // Cursor advances alone (including assistant tokens) are not new observable work.
      if (sameVisibleWork(snapshot, next)) return true;
      snapshot = freezeSnapshot(next);
      for (const listener of listeners) listener();
      return true;
    },
    resume: () => {
      active = true;
    },
    dispose: () => {
      if (!active) return;
      active = false;
      // Scope invalidation also clears pinned observations held by a retained consumer.
      snapshot = freezeSnapshot({
        scope: snapshot.scope,
        status: "deleted",
        sequence: 0,
        actors: [],
        entries: [],
        truncated: false,
      });
      for (const listener of listeners) listener();
      listeners.clear();
    },
  });
}
