import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ActivityEntry, ActivityScope, ActivitySnapshot } from "@t3tools/plugin-api/ui";
import * as Atom from "effect/reactivity/Atom";

import { scopeThreadRef } from "../environment/scoped.ts";
import { derivePluginActivity, type PluginActivityLabels } from "./pluginActivity.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import {
  mergeWorkspaceActivityEntries,
  visitWorkspaceActivityChildren,
  workspaceActivitySourceThreadIds,
} from "./workspaceActivityEntries.ts";

export interface WorkspaceActivityState {
  readonly snapshot: ActivitySnapshot;
  /** Threads whose resources a panel in this scope may open: the thread and its own agents. */
  readonly sourceThreadIds: ReadonlyArray<string>;
}

type ThreadDetails = Pick<
  ReturnType<typeof createEnvironmentThreadDetailAtoms<unknown>>,
  "quietThreadAtom" | "statusAtom" | "sequenceAtom"
>;

/** The key of one panel scope and its labels, as `workspaceActivityAtom` takes it. */
export function workspaceActivityKey(scope: ActivityScope, labels: PluginActivityLabels): string {
  return JSON.stringify([scope, labels]);
}

/**
 * A workspace panel's activity: the thread's work and that of the agents it started, bounded and
 * held to the panel's project. Web and both mobile clients derive it from their own thread details.
 */
export function createWorkspaceActivityAtoms(details: ThreadDetails) {
  return Atom.family((scopeKey: string) => {
    const [scope, labels]: [ActivityScope, PluginActivityLabels] = JSON.parse(scopeKey);
    const label = Atom.withLabel(`workspace-activity:${scopeKey}`);
    if (scope.threadId === "") {
      // A project without threads has no work to wait for, so it never reports synchronizing.
      const empty: WorkspaceActivityState = {
        snapshot: {
          scope,
          status: "empty",
          sequence: 0,
          actors: [],
          entries: [],
          truncated: false,
        },
        sourceThreadIds: [],
      };
      return Atom.make((): WorkspaceActivityState => empty).pipe(Atom.setIdleTTL(0), label);
    }
    const ref = scopeThreadRef(scope.environmentId as EnvironmentId, scope.threadId as ThreadId);
    return Atom.make((get): WorkspaceActivityState => {
      const root = get(details.quietThreadAtom(ref));
      const status = get(details.statusAtom(ref));
      const snapshot = derivePluginActivity({
        scope,
        projection: root?.projection ?? null,
        status,
        labels,
        // Assistant token events advance the cursor without changing the work visible in this pane.
        sequence: get.once(details.sequenceAtom(ref)),
      });
      if (snapshot.actors.length === 0) return { snapshot, sourceThreadIds: [] };
      const actors = new Map(snapshot.actors.map((actor) => [actor.id, actor]));
      const ownedActors = new Set([snapshot.actors[0]!.id]);
      const streams: Array<ReadonlyArray<ActivityEntry>> = [snapshot.entries];
      let truncated = snapshot.truncated;
      let synchronizing = status === "synchronizing";
      const excluded = new Set<string>();
      const visited = visitWorkspaceActivityChildren({
        environmentId: scope.environmentId,
        threadId: scope.threadId,
        actors: snapshot.actors,
        visit: (child) => {
          const childRef = scopeThreadRef(
            child.environmentId as EnvironmentId,
            child.sourceThreadId as ThreadId,
          );
          const detail = get(details.quietThreadAtom(childRef));
          const childStatus = get(details.statusAtom(childRef));
          if (childStatus === "deleted") {
            excluded.add(child.sourceThreadId);
            return;
          }
          if (detail && detail.projection.thread.projectId !== scope.projectId) {
            // A link into another project must not carry that project's work into this scope.
            excluded.add(child.sourceThreadId);
            return;
          }
          synchronizing ||= childStatus !== "live";
          if (!detail) return;
          const childSnapshot = derivePluginActivity({
            scope: { ...scope, threadId: child.sourceThreadId },
            projection: detail.projection,
            status: childStatus,
            labels,
            sequence: get.once(details.sequenceAtom(childRef)),
          });
          truncated ||= childSnapshot.truncated;
          for (const actor of childSnapshot.actors) {
            // A cyclic link in a descendant cannot replace an ancestor's own canonical identity.
            if (ownedActors.has(actor.id)) continue;
            const existing = actors.get(actor.id);
            actors.set(actor.id, {
              ...actor,
              parentId:
                actor.parentId ?? existing?.parentId ?? child.parentId ?? snapshot.actors[0]!.id,
              label: actor.label || existing?.label || "",
            });
          }
          if (childSnapshot.actors[0]) ownedActors.add(childSnapshot.actors[0].id);
          streams.push(childSnapshot.entries);
          return childSnapshot.actors;
        },
      });
      const merged = mergeWorkspaceActivityEntries(streams);
      const retained = merged.entries;
      const retainedActors = new Set([
        snapshot.actors[0]!.id,
        ...visited.children.map((child) => child.id),
        ...retained.map((entry) => entry.actorId),
      ]);
      const visibleActors = [...actors.values()].filter((actor) => retainedActors.has(actor.id));
      return {
        sourceThreadIds: workspaceActivitySourceThreadIds(
          scope.environmentId,
          actors.values(),
          excluded,
        ),
        snapshot: {
          ...snapshot,
          status: status === "live" && synchronizing ? "synchronizing" : status,
          actors: visibleActors,
          entries: retained,
          truncated: truncated || visited.truncated || merged.truncated,
        },
      };
    }).pipe(Atom.setIdleTTL(0), label);
  });
}
