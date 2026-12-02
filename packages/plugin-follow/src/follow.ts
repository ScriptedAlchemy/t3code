import type { ActivityEntry, ActivitySnapshot } from "@t3tools/plugin-api/ui";

export interface FollowSelection {
  readonly actorId: string | null;
  readonly mode: "following" | "paused" | "pinned";
  readonly captured: ActivityEntry | null;
  readonly targetIndex: number;
}

export const initialFollowSelection: FollowSelection = Object.freeze({
  actorId: null,
  mode: "following",
  captured: null,
  targetIndex: 0,
});

export function followedActor(snapshot: ActivitySnapshot, selection: FollowSelection) {
  return (
    selection.actorId ??
    snapshot.actors.find(
      (actor) =>
        actor.environmentId === snapshot.scope.environmentId &&
        actor.sourceThreadId === snapshot.scope.threadId,
    )?.id ??
    snapshot.actors.find((actor) => actor.parentId === undefined)?.id ??
    snapshot.actors[0]?.id ??
    null
  );
}

export function currentFollowEntry(snapshot: ActivitySnapshot, selection: FollowSelection) {
  if (snapshot.status === "deleted") return null;
  if (selection.mode !== "following") return selection.captured;
  const actorId = followedActor(snapshot, selection);
  return (
    snapshot.entries.findLast(
      (entry) =>
        entry.actorId === actorId &&
        entry.kind !== "subagent" &&
        entry.targets.some((target) => target.kind !== "activity"),
    ) ??
    snapshot.entries.findLast((entry) => entry.actorId === actorId && entry.kind !== "subagent") ??
    snapshot.entries.findLast((entry) => entry.actorId === actorId) ??
    null
  );
}

export function selectFollowActor(actorId: string): FollowSelection {
  return { ...initialFollowSelection, actorId };
}

export function captureFollowEntry(
  selection: FollowSelection,
  entry: ActivityEntry | null,
  mode: "paused" | "pinned",
  targetIndex = selection.targetIndex,
): FollowSelection {
  if (entry === null) return selection;
  return { ...selection, actorId: entry.actorId, mode, captured: entry, targetIndex };
}

export function resumeFollowing(selection: FollowSelection): FollowSelection {
  return { ...initialFollowSelection, actorId: selection.actorId };
}
