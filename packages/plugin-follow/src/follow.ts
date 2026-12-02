import type { ActivityEntry, ActivitySnapshot } from "@t3tools/plugin-api/ui";

export type FollowSelection =
  | { readonly mode: "following"; readonly actorId: string | null }
  | {
      readonly mode: "paused" | "pinned";
      readonly actorId: string;
      readonly captured: ActivityEntry;
      readonly targetIndex: number;
      readonly latestActivityId: string;
    };

export function followActor(actorId: string | null): FollowSelection {
  return { mode: "following", actorId };
}

export const initialFollowSelection = Object.freeze(followActor(null));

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

export function captureFollowEntry(
  selection: FollowSelection,
  entry: ActivityEntry | null,
  mode: "paused" | "pinned",
  latestActivityId: string | undefined,
  targetIndex = selection.mode === "following" ? 0 : selection.targetIndex,
): FollowSelection {
  if (entry === null) return selection;
  return {
    actorId: entry.actorId,
    mode,
    captured: entry,
    targetIndex,
    latestActivityId:
      selection.mode === "following" ? (latestActivityId ?? entry.id) : selection.latestActivityId,
  };
}
