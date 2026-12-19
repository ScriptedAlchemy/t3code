import {
  workspaceResourceKey,
  type ActivityEntry,
  type UiPlugin,
  type WorkspaceObservation,
  type WorkspacePanelProps,
  type WorkspaceResource,
} from "@t3tools/plugin-api/ui";
import { useState, useSyncExternalStore } from "react";

import {
  captureFollowEntry,
  currentFollowEntry,
  followActor,
  followedActor,
  initialFollowSelection,
  type FollowSelection,
} from "./follow.ts";
import { followIdentity } from "./identity.ts";
import styles from "./follow.module.css";

const visibleActivityLimit = 20;

function resourceLabel(resource: WorkspaceResource, entry: ActivityEntry): string {
  switch (resource.kind) {
    case "file":
      return resource.line === undefined ? resource.path : `${resource.path}:${resource.line}`;
    case "diff":
      return resource.path ?? entry.title;
    case "url":
      return resource.url;
    case "pull-request":
      return `${resource.repository}#${resource.number}`;
    case "device":
      return resource.name;
    default:
      return entry.title;
  }
}

function ObservedResource({
  resource,
  entry,
  parts,
  actions,
  labels,
  live,
  onUserInteraction,
}: Pick<WorkspacePanelProps, "parts" | "actions" | "labels"> & {
  readonly resource: WorkspaceResource;
  readonly entry: ActivityEntry;
  readonly live: boolean;
  readonly onUserInteraction: () => void;
}) {
  const [observation, setObservation] = useState<WorkspaceObservation | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly observationId: string | null;
    readonly status: "attached" | "unavailable" | "open-unavailable";
  } | null>(null);
  const currentFeedback =
    feedback?.observationId === (observation?.id ?? null) ? feedback.status : null;
  const attach = () => {
    if (observation === null) return;
    const result = actions.attachObservation(observation);
    setFeedback({
      observationId: observation.id,
      status: result.status === "completed" ? "attached" : "unavailable",
    });
  };
  return (
    <section className={styles.resource} aria-label={resourceLabel(resource, entry)}>
      <div className={styles.resourceToolbar}>
        <span className={styles.resourceTitle}>{resourceLabel(resource, entry)}</span>
        <div className={styles.actions}>
          <parts.ActionButton
            disabled={observation === null}
            onClick={attach}
            data-testid="follow-attach"
          >
            {labels.attach}
          </parts.ActionButton>
          <parts.ActionButton
            disabled={actions.canOpenResource?.(resource) === false}
            onClick={async () => {
              onUserInteraction();
              const action = actions.openResource(resource);
              const result = action.status === "pending" ? await action.result : action;
              if (result.status !== "completed") {
                setFeedback({ observationId: observation?.id ?? null, status: "open-unavailable" });
              }
            }}
            data-testid="follow-open"
          >
            {labels.open}
          </parts.ActionButton>
        </div>
      </div>
      {currentFeedback !== null && (
        <span className={styles.feedback} role="status" data-testid="follow-attachment-status">
          {currentFeedback === "attached"
            ? labels.attached
            : currentFeedback === "open-unavailable"
              ? labels.unavailable
              : labels.attachUnavailable}
        </span>
      )}
      <div
        className={styles.resourceBody}
        data-testid="follow-resource"
        onWheelCapture={onUserInteraction}
        onPointerDownCapture={onUserInteraction}
        onKeyDownCapture={onUserInteraction}
      >
        <parts.ResourceView
          resource={resource}
          live={live}
          onUserInteraction={onUserInteraction}
          onObservationChange={setObservation}
        />
      </div>
    </section>
  );
}

function FollowSession({ scope, activity, parts, actions, labels }: WorkspacePanelProps) {
  const snapshot = useSyncExternalStore(
    activity.subscribe,
    activity.getSnapshot,
    activity.getSnapshot,
  );
  const [selection, setSelection] = useState<FollowSelection>(initialFollowSelection);
  const actorId = followedActor(snapshot, selection);
  const entry = currentFollowEntry(snapshot, selection);
  const targetIndex = selection.mode === "following" ? 0 : selection.targetIndex;
  const resource = entry?.targets[targetIndex] ?? entry?.targets[0] ?? null;
  const available = snapshot.status !== "deleted";
  const actorEntries = snapshot.entries.filter((candidate) => candidate.actorId === actorId);
  const recent = actorEntries.slice(-visibleActivityLimit).toReversed();
  const latest = actorEntries.at(-1);
  const newActivity =
    selection.mode !== "following" &&
    latest !== undefined &&
    latest.id !== selection.latestActivityId;
  const status = !available
    ? labels.unavailable
    : snapshot.status === "synchronizing"
      ? labels.loading
      : snapshot.status === "cached"
        ? labels.disconnected
        : selection.mode === "pinned"
          ? labels.pinned
          : selection.mode === "paused"
            ? labels.paused
            : labels.following;
  const capture = (
    entry: ActivityEntry | null,
    mode: "paused" | "pinned",
    targetIndex?: number,
  ) => {
    setSelection(captureFollowEntry(selection, entry, mode, latest?.id, targetIndex));
  };
  const pauseForInteraction = () => {
    if (selection.mode === "following") {
      capture(entry, "paused");
    }
  };

  return (
    <div
      className={styles.panel}
      data-testid="federated-follow-panel"
      data-follow-mode={selection.mode}
      data-environment-id={scope.environmentId}
      data-thread-id={scope.threadId}
    >
      <header className={styles.header}>
        <div className={styles.heading}>
          <strong>{labels.follow}</strong>
          <span className={styles.status} role="status" data-testid="follow-status">
            <span className={styles.statusDot} data-mode={selection.mode} aria-hidden="true" />
            {status}
          </span>
        </div>
        <div className={styles.actions}>
          <parts.ActionButton
            disabled={!available || entry === null}
            onClick={() => {
              if (selection.mode === "following") capture(entry, "paused");
              else setSelection(followActor(selection.actorId));
            }}
            data-testid="follow-toggle"
          >
            {selection.mode === "following" ? labels.pause : labels.resume}
          </parts.ActionButton>
          <parts.ActionButton
            disabled={!available || entry === null}
            aria-pressed={selection.mode === "pinned"}
            onClick={() => capture(entry, selection.mode === "pinned" ? "paused" : "pinned")}
            data-testid="follow-pin"
          >
            {selection.mode === "pinned" ? labels.unpin : labels.pin}
          </parts.ActionButton>
        </div>
      </header>

      {available && snapshot.actors.length > 0 && (
        <div className={styles.actors} role="group" aria-label={labels.agents}>
          {snapshot.actors.map((actor) => (
            <parts.ActionButton
              key={actor.id}
              aria-pressed={actorId === actor.id}
              title={actor.label}
              onClick={() => setSelection(followActor(actor.id))}
            >
              {actor.label}
            </parts.ActionButton>
          ))}
        </div>
      )}

      {newActivity && available && (
        <div className={styles.notice} data-testid="follow-new-activity">
          {labels.newActivity}
        </div>
      )}

      {entry !== null && entry.targets.length > 1 && (
        <div className={styles.targets} role="group" aria-label={entry.title}>
          {entry.targets.map((target, index) => (
            <parts.ActionButton
              key={workspaceResourceKey(target)}
              aria-pressed={target === resource}
              title={resourceLabel(target, entry)}
              onClick={() => capture(entry, "paused", index)}
            >
              {resourceLabel(target, entry)}
            </parts.ActionButton>
          ))}
        </div>
      )}

      {entry !== null && resource !== null ? (
        <ObservedResource
          key={workspaceResourceKey(resource)}
          resource={resource}
          entry={entry}
          parts={parts}
          actions={actions}
          labels={labels}
          live={selection.mode === "following"}
          onUserInteraction={pauseForInteraction}
        />
      ) : (
        <div className={styles.empty} data-testid="follow-empty" role="status">
          {!available
            ? labels.unavailable
            : snapshot.status === "synchronizing"
              ? labels.loading
              : entry === null
                ? labels.waiting
                : labels.noTarget}
        </div>
      )}

      {available && recent.length > 0 && (
        <section className={styles.activity} aria-label={labels.activity}>
          <div className={styles.activityHeading}>
            <strong>{labels.activity}</strong>
            {(snapshot.truncated || actorEntries.length > visibleActivityLimit) && (
              <span>{labels.truncated}</span>
            )}
          </div>
          <ol className={styles.activityList}>
            {recent.map((candidate) => (
              <li key={candidate.id}>
                <button
                  type="button"
                  className={styles.activityRow}
                  aria-pressed={entry?.id === candidate.id}
                  onClick={() => capture(candidate, "paused", 0)}
                >
                  <span
                    className={styles.activityDot}
                    data-status={candidate.status}
                    aria-hidden="true"
                  />
                  <span>{candidate.title}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

function FollowPanel(props: WorkspacePanelProps) {
  const { environmentId, projectId, threadId } = props.scope;
  return <FollowSession key={JSON.stringify([environmentId, projectId, threadId])} {...props} />;
}

export const uiPlugin = {
  ...followIdentity,
  target: "web",
  contributions: [{ localId: "pane", kind: "workspace.panel", Component: FollowPanel }],
} satisfies UiPlugin;

export const runtimeIdentity = { useState, useSyncExternalStore, workspaceResourceKey };
