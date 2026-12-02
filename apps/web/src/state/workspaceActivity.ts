import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  derivePluginActivity,
  type PluginActivityLabels,
} from "@t3tools/client-runtime/state/plugin-activity";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ActivityEntry, ActivityScope, ActivitySnapshot } from "@t3tools/plugin-api/ui";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails } from "./threads";
import {
  mergeWorkspaceActivityEntries,
  workspaceActivitySourceThreadIds,
} from "./workspaceActivityEntries";

const MAX_CHILDREN = 8;

interface WorkspaceActivityState {
  readonly snapshot: ActivitySnapshot;
  readonly sourceThreadIds: ReadonlyArray<string>;
}

export const workspaceActivityAtom = Atom.family((scopeKey: string) => {
  const [scope, labels]: [ActivityScope, PluginActivityLabels] = JSON.parse(scopeKey);
  const ref = scopeThreadRef(scope.environmentId as EnvironmentId, scope.threadId as ThreadId);
  return Atom.make((get): WorkspaceActivityState => {
    const root = get(environmentThreadDetails.quietThreadAtom(ref));
    const status = get(environmentThreadDetails.statusAtom(ref));
    const snapshot = derivePluginActivity({
      scope,
      projection: root?.projection ?? null,
      status,
      labels,
      // Assistant token events advance the cursor without changing the work visible in this pane.
      sequence: get.once(environmentThreadDetails.sequenceAtom(ref)),
    });
    if (snapshot.actors.length === 0) return { snapshot, sourceThreadIds: [] };
    const children = snapshot.actors.filter(
      (child) => child.environmentId === ref.environmentId && child.sourceThreadId !== ref.threadId,
    );
    const actors = new Map(snapshot.actors.map((actor) => [actor.id, actor]));
    const streams: Array<ReadonlyArray<ActivityEntry>> = [snapshot.entries];
    let truncated = snapshot.truncated || children.length > MAX_CHILDREN;
    let synchronizing = status === "synchronizing";
    for (const child of children.slice(0, MAX_CHILDREN)) {
      const childRef = scopeThreadRef(
        child.environmentId as EnvironmentId,
        child.sourceThreadId as ThreadId,
      );
      const detail = get(environmentThreadDetails.quietThreadAtom(childRef));
      const childStatus = get(environmentThreadDetails.statusAtom(childRef));
      if (childStatus === "deleted") continue;
      synchronizing ||= childStatus !== "live";
      if (!detail) continue;
      const childSnapshot = derivePluginActivity({
        scope: {
          ...scope,
          threadId: child.sourceThreadId,
          projectId: detail.projection.thread.projectId,
        },
        projection: detail.projection,
        status: childStatus,
        labels,
        sequence: get.once(environmentThreadDetails.sequenceAtom(childRef)),
      });
      truncated ||= childSnapshot.truncated;
      for (const actor of childSnapshot.actors) {
        const existing = actors.get(actor.id);
        actors.set(actor.id, {
          ...actor,
          ...(actor.parentId ? {} : { parentId: snapshot.actors[0]!.id }),
          label: actor.label || existing?.label || "",
        });
      }
      streams.push(childSnapshot.entries);
    }
    const merged = mergeWorkspaceActivityEntries(streams);
    const retained = merged.entries;
    const retainedActors = new Set([
      snapshot.actors[0]!.id,
      ...children.slice(0, MAX_CHILDREN).map((child) => child.id),
      ...retained.map((entry) => entry.actorId),
    ]);
    const visibleActors = [...actors.values()].filter((actor) => retainedActors.has(actor.id));
    return {
      sourceThreadIds: workspaceActivitySourceThreadIds(scope.environmentId, actors.values()),
      snapshot: {
        ...snapshot,
        status: status === "live" && synchronizing ? "synchronizing" : status,
        actors: visibleActors,
        entries: retained,
        truncated: truncated || merged.truncated,
      },
    };
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`workspace-activity:${scopeKey}`));
});
