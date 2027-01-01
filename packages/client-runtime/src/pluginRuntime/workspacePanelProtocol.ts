import type { ActivitySnapshot } from "@t3tools/plugin-api/activity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { FeatureBridgeContext, HostId } from "./featureBridge.ts";

/**
 * Wire shapes for a workspace panel in the runtime page. They mirror `@t3tools/plugin-api/activity`
 * and stay inside the bounds `derivePluginActivity` and the entry merge already keep.
 */
const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
/** An activity id: several host ids joined as JSON. */
const ActivityId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(16_384));
const Text = Schema.String.check(Schema.isMaxLength(256));
const Location = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096));
const Line = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A project without threads has no thread; web names that scope with an empty thread ID. */
export const WorkspacePanelScope = Schema.Struct({
  environmentId: HostId,
  projectId: HostId,
  threadId: Schema.String.check(Schema.isMaxLength(4096)),
});

const resource = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({ environmentId: HostId, threadId: HostId, ...fields });

export const WorkspaceResourceSchema = Schema.Union([
  resource({
    kind: Schema.Literal("file"),
    path: Location,
    line: Schema.optionalKey(Line),
    sourceItemId: Schema.optionalKey(HostId),
  }),
  resource({
    kind: Schema.Literal("diff"),
    itemId: HostId,
    runId: Schema.optionalKey(HostId),
    path: Schema.optionalKey(Location),
  }),
  resource({ kind: Schema.Literal("command"), itemId: HostId }),
  resource({ kind: Schema.Literal("url"), url: Location }),
  resource({ kind: Schema.Literal("preview"), tabId: Id }),
  resource({
    kind: Schema.Literal("device"),
    hostId: Id,
    deviceId: Id,
    platform: Schema.Literals(["ios", "android"]),
    name: Text,
  }),
  resource({ kind: Schema.Literal("thread"), targetThreadId: HostId }),
  resource({
    kind: Schema.Literal("runtime-request"),
    requestId: HostId,
    projectId: Schema.optionalKey(HostId),
  }),
  resource({
    kind: Schema.Literal("pull-request"),
    repository: Location,
    number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    url: Location,
    projectId: HostId,
    host: Schema.optionalKey(Text),
  }),
  resource({ kind: Schema.Literal("activity"), itemId: HostId }),
]);

const ActivityActor = Schema.Struct({
  id: ActivityId,
  label: Text,
  environmentId: HostId,
  sourceThreadId: HostId,
  parentId: Schema.optionalKey(ActivityId),
});

const ActivityEntry = Schema.Struct({
  id: ActivityId,
  itemId: HostId,
  actorId: ActivityId,
  runId: Schema.NullOr(HostId),
  kind: Schema.Literals([
    "file_change",
    "file_search",
    "web_search",
    "command_execution",
    "dynamic_tool",
    "subagent",
    "checkpoint",
  ]),
  title: Text,
  status: Schema.Literals([
    "idle",
    "pending",
    "running",
    "waiting",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  updatedAt: Schema.String.check(Schema.isMaxLength(64)),
  targets: Schema.Array(WorkspaceResourceSchema).check(Schema.isMaxLength(16)),
});

export const ActivitySnapshotSchema = Schema.Struct({
  scope: WorkspacePanelScope,
  status: Schema.Literals(["empty", "cached", "synchronizing", "live", "deleted"]),
  sequence: Schema.Number,
  actors: Schema.Array(ActivityActor).check(Schema.isMaxLength(512)),
  entries: Schema.Array(ActivityEntry).check(Schema.isMaxLength(128)),
  truncated: Schema.Boolean,
});

const strict = { onExcessProperty: "error" } as const;
const readSnapshot = Schema.decodeUnknownOption(ActivitySnapshotSchema, strict);
const readActor = Schema.decodeUnknownOption(ActivityActor, strict);
const readEntry = Schema.decodeUnknownOption(ActivityEntry, strict);

/**
 * The activity a panel can be sent. An actor or entry the bridge cannot carry is left out, and the
 * snapshot says it is truncated: one unreadable item must not cost the whole panel.
 */
export function bridgedActivity(snapshot: ActivitySnapshot): ActivitySnapshot {
  if (Option.isSome(readSnapshot(snapshot))) return snapshot;
  const lostActors = new Set<string>();
  const actors = snapshot.actors.filter((actor) => {
    if (Option.isSome(readActor(actor))) return true;
    lostActors.add(actor.id);
    return false;
  });
  const entries = snapshot.entries.filter(
    (entry) => !lostActors.has(entry.actorId) && Option.isSome(readEntry(entry)),
  );
  return { ...snapshot, actors, entries, truncated: true };
}

/**
 * One plugin's workspace panel in one project. The host pushes each new activity snapshot; the page
 * keeps the plugin mounted, so a panel's own state, such as a paused Follow, survives a reconnect.
 */
export const WorkspacePanelMount = Schema.Struct({
  surface: Schema.Literal("workspace.panel"),
  /** `<pluginId>/<localId>` of the panel. */
  contributionId: Id,
  /** The admitted release the panel was listed from; the page renders no other. */
  release: Schema.Struct({ pluginId: Id, releaseId: Id }),
  scope: WorkspacePanelScope,
  activity: ActivitySnapshotSchema,
  /** Whether this connection may read the project's files, as web's panel checks before showing one. */
  canReadFiles: Schema.Boolean,
  /** Set when the host relays preview and device frames and this session may read screens. */
  screens: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Present when the host can add context to the panel's thread composer: the largest attachment
   * it accepts, so the page refuses a larger one at once, as web's panel answers synchronously.
   */
  attach: Schema.NullOr(Schema.Struct({ maxBytes: Schema.Int.check(Schema.isGreaterThan(0)) })),
  /** Present when the host lets the panel read its own plugin's operations in this project. */
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type WorkspacePanelMount = typeof WorkspacePanelMount.Type;

export const WORKSPACE_RESOURCE_TEXT_LIMIT = 512 * 1024;

/** The text of a resource the host read for the page's resource viewer. */
export const WorkspaceResourceText = Schema.Struct({
  ok: Schema.Literal(true),
  /** A file name, so the viewer picks the right highlighting. */
  name: Location,
  text: Schema.String.check(Schema.isMaxLength(WORKSPACE_RESOURCE_TEXT_LIMIT)),
  truncated: Schema.Boolean,
});
export type WorkspaceResourceText = typeof WorkspaceResourceText.Type;

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

/** A source location a panel asks the host to open, as `WorkspaceSourceLocation` names it. */
export const WorkspaceSourceLocationSchema = Schema.Union([
  Schema.Struct({
    ...WorkspacePanelScope.fields,
    threadId: HostId,
    kind: Schema.Literal("workspace"),
    checkoutDigest: Digest,
    path: Location,
    line: Schema.optionalKey(Line),
    sha256: Schema.optionalKey(Digest),
  }),
  Schema.Struct({
    ...WorkspacePanelScope.fields,
    threadId: HostId,
    kind: Schema.Literal("review"),
    host: Text,
    repository: Location,
    number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    side: Schema.Literals(["base", "head"]),
    commit: Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{7,64}$/)),
    path: Location,
    line: Schema.optionalKey(Line),
    sha256: Digest,
  }),
]);

/** Image types a screen capture may attach as. */
export const WORKSPACE_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
/**
 * The raw bytes one image part carries. Base64 grows it by a third, so a part with its envelope
 * stays well inside one bridge message; larger images arrive in several parts.
 */
export const WORKSPACE_IMAGE_PART_BYTES = 768 * 1024;

const ObservationRef = Schema.Struct({ id: Id, resource: WorkspaceResourceSchema, label: Text });

/** What the page sends to attach an observation: what web's capture holds for one. */
export const WorkspaceObservationContext = Schema.Struct({
  ...ObservationRef.fields,
  text: Schema.String.check(Schema.isMaxLength(WORKSPACE_RESOURCE_TEXT_LIMIT)),
  truncated: Schema.Boolean,
  /** A frame the host relayed and still holds; the host attaches its original bytes. */
  image: Schema.optionalKey(Schema.Struct({ frameId: Id })),
});
export type WorkspaceObservationContext = typeof WorkspaceObservationContext.Type;

/** One part of a captured image the page sends in order; the first names it and its size. */
export const WorkspaceImagePart = Schema.Struct({
  transferId: Id,
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  base64: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(Math.ceil(WORKSPACE_IMAGE_PART_BYTES / 3) * 4),
  ),
  header: Schema.optionalKey(
    Schema.Struct({
      observation: ObservationRef,
      mimeType: Schema.Literals(WORKSPACE_IMAGE_MIME_TYPES),
      totalBytes: Schema.Int.check(Schema.isGreaterThan(0)),
      capturedAt: Schema.String.check(Schema.isMaxLength(64)),
    }),
  ),
});
export type WorkspaceImagePart = typeof WorkspaceImagePart.Type;

/** How the host answered `workspace.openResource`, as `WorkspaceActionResult`. */
export const WorkspaceOpenResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("completed") }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.Literals([
      "inactive",
      "stale-observation",
      "scope-mismatch",
      "unavailable",
      "permission-denied",
      "source-changed",
    ]),
  }),
  Schema.Struct({ status: Schema.Literal("failed") }),
]);
export type WorkspaceOpenResult = typeof WorkspaceOpenResult.Type;
