import type { ActivitySnapshot, WorkspaceResource } from "@t3tools/plugin-api/activity";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import * as Schema from "effect/Schema";

import type { ServerConfig } from "@t3tools/contracts/server";

import { featureContributionGeneration } from "./admission.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";
import type { PluginRuntimeHandlers } from "./host.ts";
import { WORKSPACE_IMAGE_MAX_BYTES, type WorkspacePanelMedia } from "./workspacePanelMedia.ts";
import type { PluginCapability } from "./capabilities.ts";
import type { PluginRuntimeMethod, PluginRuntimeMount, PluginRuntimeParams } from "./protocol.ts";
import {
  WORKSPACE_IMAGE_MIME_TYPES,
  WORKSPACE_RESOURCE_TEXT_LIMIT,
  WorkspacePanelMount,
  type WorkspaceOpenResult,
  type WorkspaceTurnAnswer,
  type WorkspaceResourceText,
} from "./workspacePanelProtocol.ts";
import type { WorkspaceActivityFailure, WorkspaceActivityRead } from "./workspacePanelActivity.ts";
import {
  relayWorkspaceFrames,
  type WorkspaceFrameOpen,
  type WorkspaceFramePermission,
  type WorkspaceFrameResource,
} from "./workspacePanelFrames.ts";

/** Screens one panel may watch at once; each holds one frame in flight. */
export const WORKSPACE_FRAME_MAX_WATCHES = 4;
const frameWatches = new WeakMap<WorkspacePanelMount, number>();
/** Panels whose turn the client is still sending. Clients rebuild handlers each render. */
const turnsStarting = new WeakSet<WorkspacePanelMount>();

const decodeMount = Schema.decodeUnknownSync(WorkspacePanelMount, { onExcessProperty: "error" });

/**
 * The workspace panels a client may open in an environment: each from exactly the release the
 * environment runs, in the order the plugins declare.
 */
export function admittedWorkspacePanels(
  config: Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined,
  environmentId: string,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): ReadonlyArray<PluginRuntimeContribution & { readonly surface: "workspace.panel" }> {
  return contributions.flatMap((entry) =>
    entry.surface === "workspace.panel" &&
    featureContributionGeneration(config, environmentId, entry) !== null
      ? [{ ...entry, surface: "workspace.panel" as const }]
      : [],
  );
}

/** What a client mounts for a panel. Null when a field would not pass the bridge. */
export function workspacePanelMount(input: {
  readonly contributionId: string;
  readonly release: { readonly pluginId: string; readonly releaseId: string };
  readonly activity: ActivitySnapshot;
  readonly canReadFiles: boolean;
  readonly attach: { readonly maxBytes: number } | null;
  /** True when this client relays preview and device frames and the session may read screens. */
  readonly screens?: boolean;
  /** True when this client can start a turn on the panel's thread. */
  readonly turns?: boolean;
  readonly feature?: FeatureBridgeContext;
}): WorkspacePanelMount | null {
  try {
    return decodeMount({
      surface: "workspace.panel",
      contributionId: input.contributionId,
      release: input.release,
      scope: input.activity.scope,
      activity: input.activity,
      canReadFiles: input.canReadFiles,
      attach: input.attach,
      ...(input.screens === true ? { screens: true } : {}),
      ...(input.turns === true ? { turns: true } : {}),
      ...(input.feature ? { feature: input.feature } : {}),
    });
  } catch {
    return null;
  }
}

/** Where a client opens a panel's resource. Other kinds stay in the panel's own viewer. */
export type WorkspaceResourceDestination =
  | { readonly kind: "thread"; readonly environmentId: string; readonly threadId: string }
  | {
      readonly kind: "pull-request";
      readonly environmentId: string;
      readonly projectId: string;
      readonly threadId: string;
      readonly url: string;
      readonly repository: string;
      readonly number: number;
      readonly host?: string;
    }
  | { readonly kind: "url"; readonly url: string }
  | {
      readonly kind: "file";
      readonly environmentId: string;
      readonly threadId: string;
      readonly path: string;
      readonly line?: number;
    }
  | {
      /** A reviewed pull request revision the host read and verified; shown read-only. */
      readonly kind: "revision";
      readonly environmentId: string;
      readonly threadId: string;
      readonly revision: VerifiedRevision;
    };

/** What the panel's scope allows right now, read per request. */
export interface WorkspacePanelAccess {
  /** The panel's thread and the agents it started, as the shared activity derives them. */
  readonly sourceThreadIds: ReadonlyArray<string>;
  readonly canReadFiles: boolean;
  /** Whether the panel's thread composer takes context now, and how large; null when it does not. */
  readonly attach?: { readonly maxBytes: number } | null;
}

const refused = <R extends Extract<WorkspaceOpenResult, { status: "refused" }>["reason"]>(
  reason: R,
) => ({ status: "refused", reason }) as const;

/** A path inside the checkout, relative and without `.` or `..` parts, as web's source check takes. */
function isWorkspaceCheckoutPath(path: string): boolean {
  return (
    !path.startsWith("/") &&
    !path.includes("\0") &&
    !/[\\:]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const isWebUrl = (value: string) => {
  const url = URL.parse(value);
  return url !== null && (url.protocol === "https:" || url.protocol === "http:");
};

/** Whether a resource belongs to the panel's scope: its environment and one of its source threads. */
function workspacePanelOwnsResource(
  mount: WorkspacePanelMount,
  access: WorkspacePanelAccess,
  resource: WorkspaceResource,
): boolean {
  return (
    resource.environmentId === mount.scope.environmentId &&
    access.sourceThreadIds.includes(resource.threadId)
  );
}

/**
 * Where a resource opens, or why it does not, by web's panel rules: a thread only among the
 * panel's own sources, a pull request only of the panel's project, a web address, or a checkout file
 * the connection may read. Every other kind is refused as unavailable on mobile.
 */
export function workspaceResourceDestination(
  mount: WorkspacePanelMount,
  access: WorkspacePanelAccess,
  resource: WorkspaceResource,
):
  | { readonly status: "open"; readonly destination: WorkspaceResourceDestination }
  | WorkspaceOpenResult {
  if (!workspacePanelOwnsResource(mount, access, resource)) return refused("scope-mismatch");
  switch (resource.kind) {
    case "thread":
      return workspacePanelOwnsResource(mount, access, {
        ...resource,
        threadId: resource.targetThreadId,
      })
        ? {
            status: "open",
            destination: {
              kind: "thread",
              environmentId: resource.environmentId,
              threadId: resource.targetThreadId,
            },
          }
        : refused("scope-mismatch");
    case "pull-request":
      return resource.projectId === mount.scope.projectId
        ? {
            status: "open",
            destination: {
              kind: "pull-request",
              environmentId: resource.environmentId,
              projectId: resource.projectId,
              threadId: resource.threadId,
              url: resource.url,
              repository: resource.repository,
              number: resource.number,
              ...(resource.host === undefined ? {} : { host: resource.host }),
            },
          }
        : refused("scope-mismatch");
    case "url":
      return isWebUrl(resource.url)
        ? { status: "open", destination: { kind: "url", url: resource.url } }
        : refused("unavailable");
    case "file":
      if (!access.canReadFiles) return refused("permission-denied");
      return isWorkspaceCheckoutPath(resource.path)
        ? {
            status: "open",
            destination: {
              kind: "file",
              environmentId: resource.environmentId,
              threadId: resource.threadId,
              path: resource.path,
              ...(resource.line === undefined ? {} : { line: resource.line }),
            },
          }
        : refused("unavailable");
    default:
      return refused("unavailable");
  }
}

/**
 * The text file an attached observation becomes, as web's panel names and writes it: its label,
 * where it came from and the captured text. `suffix` is the host's translated "Context" or
 * "Excerpt" for a truncated capture.
 */
export function workspaceObservationAttachment(input: {
  readonly id: string;
  readonly label: string;
  readonly resource: Pick<WorkspaceResource, "kind" | "environmentId" | "threadId">;
  readonly text: string;
  readonly suffix: string;
}): { readonly name: string; readonly body: string } {
  const { resource } = input;
  return {
    name: `${resource.kind}-${input.suffix}-${input.id}.txt`,
    body: `${input.label}\n${resource.environmentId} / ${resource.threadId}\n\n${input.text}`,
  };
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * Whether the host attaches this observation now, by web's rules: in scope, file contents only
 * with file reads, and within the size the composer takes. The page asks the same before sending.
 */
export function workspaceAttachAdmission(
  mount: Pick<WorkspacePanelMount, "scope">,
  access: Pick<WorkspacePanelAccess, "sourceThreadIds" | "canReadFiles" | "attach">,
  observation: { readonly resource: WorkspaceResource; readonly body: string },
): {
  readonly status: "refused";
  readonly reason: "scope-mismatch" | "permission-denied" | "unavailable";
} | null {
  const { resource } = observation;
  if (
    resource.environmentId !== mount.scope.environmentId ||
    !access.sourceThreadIds.includes(resource.threadId)
  )
    return refused("scope-mismatch");
  if (
    !access.attach ||
    mount.scope.threadId === "" ||
    (resource.kind === "file" && !access.canReadFiles)
  )
    return refused("permission-denied");
  if (utf8Bytes(observation.body) > access.attach.maxBytes) return refused("unavailable");
  return null;
}

export type WorkspaceImageMimeType = (typeof WORKSPACE_IMAGE_MIME_TYPES)[number];

/** The image file an attached screen capture becomes, as web names it. */
function workspaceImageAttachmentName(
  resource: Pick<WorkspaceResource, "kind">,
  mimeType: WorkspaceImageMimeType,
  id: string,
): string {
  return `${resource.kind}-${id}.${mimeType.slice("image/".length)}`;
}

/**
 * Whether the host attaches a screen capture now: in scope, with the attach grant, a supported
 * image type and within what desktop's draft and a provider take. Bytes arrive by reference or in
 * parts, so no single bridge message carries more than its cap.
 */
export function workspaceImageAdmission(
  mount: Pick<WorkspacePanelMount, "scope">,
  access: Pick<WorkspacePanelAccess, "sourceThreadIds" | "attach">,
  image: {
    readonly resource: WorkspaceResource;
    readonly mimeType: string;
    readonly bytes: number;
  },
): {
  readonly status: "refused";
  readonly reason: "scope-mismatch" | "permission-denied" | "unavailable";
} | null {
  const { resource } = image;
  if (
    resource.environmentId !== mount.scope.environmentId ||
    !access.sourceThreadIds.includes(resource.threadId)
  )
    return refused("scope-mismatch");
  if (!access.attach || mount.scope.threadId === "") return refused("permission-denied");
  if (
    !(WORKSPACE_IMAGE_MIME_TYPES as ReadonlyArray<string>).includes(image.mimeType) ||
    image.bytes === 0 ||
    image.bytes > WORKSPACE_IMAGE_MAX_BYTES
  )
    return refused("unavailable");
  return null;
}

const decodeBase64 = (value: string): Uint8Array | null => {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

/** A checkout source as the host read it, with the identity the owning server reported. */
export interface WorkspaceSourceRead {
  readonly text: string;
  readonly checkoutDigest: string;
  readonly sha256: string;
}

/** A reviewed revision as the host read it, with what the server says it read. */
export interface WorkspaceRevisionRead {
  readonly text: string;
  readonly reviewed: {
    readonly side: "base" | "head";
    readonly commit: string;
    readonly path: string;
  };
}

/** A reviewed revision the host verified against the location the panel named. */
export interface VerifiedRevision {
  readonly projectId: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly side: "base" | "head";
  readonly commit: string;
  readonly path: string;
  readonly line?: number;
  readonly text: string;
}

type SourceLocation = PluginRuntimeParams<"workspace.openSource">["location"];

/** The exact fields the server reads a reviewed blob for, as web sends them; nothing rides along. */
function workspaceRevisionInput(
  mount: Pick<WorkspacePanelMount, "scope">,
  location: Extract<SourceLocation, { kind: "review" }>,
) {
  return {
    projectId: mount.scope.projectId,
    threadId: location.threadId,
    host: location.host,
    repository: location.repository,
    number: location.number,
    side: location.side,
    commit: location.commit.toLowerCase(),
    path: location.path,
  };
}
export type WorkspaceRevisionInput = ReturnType<typeof workspaceRevisionInput>;

const lineFits = (text: string, line: number | undefined) =>
  line === undefined || line <= text.split(/\r\n|\r|\n/, line).length;

const sha256Hex = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));

/**
 * Whether a source is the one the panel saw, by web's rules: in scope and in the checkout; for a
 * workspace file the same checkout and bytes, for a reviewed revision the same side, commit, path
 * and bytes; and the line inside the file. `read` is what the host read, or "unread" before it reads.
 */
function workspaceSourceDestination(
  mount: Pick<WorkspacePanelMount, "scope">,
  access: Pick<WorkspacePanelAccess, "sourceThreadIds" | "canReadFiles">,
  location: SourceLocation,
  read: WorkspaceSourceRead | WorkspaceRevisionRead | null | "unread",
):
  | { readonly status: "open"; readonly destination: WorkspaceResourceDestination }
  | WorkspaceOpenResult
  | "read" {
  if (
    location.environmentId !== mount.scope.environmentId ||
    location.projectId !== mount.scope.projectId ||
    !access.sourceThreadIds.includes(location.threadId)
  )
    return refused("scope-mismatch");
  // A workspace line is only meaningful against the bytes it was counted in.
  if (location.kind === "workspace" && location.line !== undefined && location.sha256 === undefined)
    return refused("unavailable");
  if (!access.canReadFiles) return refused("permission-denied");
  if (!isWorkspaceCheckoutPath(location.path)) return refused("unavailable");
  if (read === "unread") return "read";
  if (read === null) return refused("unavailable");
  if (location.kind === "workspace") {
    if (!("checkoutDigest" in read)) return refused("unavailable");
    if (
      read.checkoutDigest !== location.checkoutDigest ||
      (location.sha256 !== undefined && read.sha256 !== location.sha256)
    )
      return refused("source-changed");
    if (!lineFits(read.text, location.line)) return refused("unavailable");
    return {
      status: "open",
      destination: {
        kind: "file",
        environmentId: location.environmentId,
        threadId: location.threadId,
        path: location.path,
        ...(location.line === undefined ? {} : { line: location.line }),
      },
    };
  }
  if (!("reviewed" in read)) return refused("unavailable");
  const input = workspaceRevisionInput(mount, location);
  if (
    read.reviewed.side !== input.side ||
    read.reviewed.commit.toLowerCase() !== input.commit ||
    read.reviewed.path !== input.path
  )
    return refused("unavailable");
  if (sha256Hex(read.text) !== location.sha256) return refused("source-changed");
  if (!lineFits(read.text, location.line)) return refused("unavailable");
  return {
    status: "open",
    destination: {
      kind: "revision",
      environmentId: location.environmentId,
      threadId: location.threadId,
      revision: {
        ...input,
        ...(location.line === undefined ? {} : { line: location.line }),
        text: read.text,
      },
    },
  };
}

/**
 * Revisions verified for a viewer screen, by id. The route keeps only the id, so its params stay
 * small; a restored route whose revision is gone shows it as no longer open.
 */
export function createVerifiedRevisionStore(limit = 8) {
  const revisions = new Map<string, VerifiedRevision>();
  let next = 0;
  return {
    put(revision: VerifiedRevision): string {
      const id = `revision-${++next}`;
      revisions.set(id, revision);
      while (revisions.size > limit) revisions.delete(revisions.keys().next().value!);
      return id;
    },
    get: (id: string) => revisions.get(id) ?? null,
  };
}

/**
 * The bridge for a mounted panel. Each call is checked against the panel's current access before the
 * client opens or reads anything; a client answers `open` with whether it showed the destination.
 */
export function workspacePanelHandlers(input: {
  readonly mount: WorkspacePanelMount;
  readonly access: () => WorkspacePanelAccess;
  readonly open: (destination: WorkspaceResourceDestination) => boolean | Promise<boolean>;
  /**
   * Whether this panel is the screen shown. A panel still answering while Back removes it, or while
   * a destination it opened covers it, must not push another: Back would seem to go forward.
   */
  readonly isShown?: () => boolean;
  /** Reads a checkout file's text for the panel's viewer; null when it cannot. */
  readonly readFile: (
    resource: Extract<WorkspaceResource, { kind: "file" }>,
    signal: AbortSignal,
  ) => Promise<{ readonly text: string; readonly truncated: boolean } | null>;
  /** Adds a text file to the panel's thread composer draft; false when the draft refused it. */
  readonly attach?: (file: {
    readonly name: string;
    readonly body: string;
  }) => boolean | Promise<boolean>;
  /** The host's translated "Context" and "Excerpt" for an attached file's name. */
  readonly attachSuffix?: { readonly context: string; readonly excerpt: string };
  /** Reads a checkout source with the identity its server reports; null when it cannot. */
  readonly readSource?: (
    location: { readonly threadId: string; readonly path: string },
    signal: AbortSignal,
  ) => Promise<WorkspaceSourceRead | null>;
  /** Reads a reviewed pull request revision for exactly these fields; null when it cannot. */
  readonly readRevision?: (
    input: WorkspaceRevisionInput,
    signal: AbortSignal,
  ) => Promise<WorkspaceRevisionRead | null>;
  /** This mount's relayed frames and image transfers; disposed when the mount changes. */
  readonly media?: WorkspacePanelMedia;
  /** Adds an image to the panel's thread composer draft; false when the draft refused it. */
  readonly attachImage?: (image: {
    readonly name: string;
    readonly mimeType: WorkspaceImageMimeType;
    readonly bytes: Uint8Array;
    readonly label: string;
    readonly capturedAt: string;
  }) => boolean | Promise<boolean>;

  /** Sends a message on the panel's thread; the client checks the thread is idle as it sends. */
  readonly startTurn?: (text: string) => Promise<WorkspaceTurnAnswer>;
  /** Reads a recorded change or a command's output for the panel's viewer. */
  readonly readActivity?: (
    resource: Extract<WorkspaceResource, { kind: "diff" | "command" }>,
    signal: AbortSignal,
  ) => Promise<WorkspaceActivityRead | WorkspaceActivityFailure>;
  /**
   * Relays preview and device frames: `open` starts a trusted stream, and `permitted` says whether
   * the resource may still be shown, checked before every frame and on every `watch` notice.
   */
  readonly frames?: {
    readonly open: WorkspaceFrameOpen;
    readonly permitted: (resource: WorkspaceFrameResource) => WorkspaceFramePermission;
    readonly watch?: (resource: WorkspaceFrameResource, recheck: () => void) => () => void;
  };
}): PluginRuntimeHandlers {
  /** Attaches an image the host holds, after checking the panel's current grants again. */
  const attachHeldImage = async (image: {
    readonly observationId: string;
    readonly label: string;
    readonly resource: WorkspaceResource;
    readonly mimeType: WorkspaceImageMimeType;
    readonly bytes: Uint8Array;
    readonly capturedAt: string;
  }): Promise<WorkspaceOpenResult> => {
    if (!input.attachImage) return refused("unavailable");
    const denied = workspaceImageAdmission(input.mount, input.access(), {
      resource: image.resource,
      mimeType: image.mimeType,
      bytes: image.bytes.byteLength,
    });
    if (denied) return denied;
    try {
      return (await input.attachImage({
        name: workspaceImageAttachmentName(image.resource, image.mimeType, image.observationId),
        mimeType: image.mimeType,
        bytes: image.bytes,
        label: image.label,
        capturedAt: image.capturedAt,
      }))
        ? { status: "completed" }
        : { status: "failed" };
    } catch {
      return { status: "failed" };
    }
  };
  return {
    "workspace.imagePart": async (
      part: PluginRuntimeParams<"workspace.imagePart">,
      signal,
    ): Promise<WorkspaceOpenResult | { readonly status: "more" }> => {
      if (signal.aborted) return refused("inactive");
      if (!input.media || !input.attachImage) return refused("unavailable");
      if (part.header) {
        // The first part is checked before any bytes are kept, as the page checked it.
        const denied = workspaceImageAdmission(input.mount, input.access(), {
          resource: part.header.observation.resource,
          mimeType: part.header.mimeType,
          bytes: part.header.totalBytes,
        });
        if (denied) return denied;
      }
      const bytes = decodeBase64(part.base64);
      if (bytes === null) return refused("unavailable");
      const result = input.media.part({
        transferId: part.transferId,
        offset: part.offset,
        bytes,
        ...(part.header
          ? {
              header: {
                observationId: part.header.observation.id,
                label: part.header.observation.label,
                resource: part.header.observation.resource,
                mimeType: part.header.mimeType,
                totalBytes: part.header.totalBytes,
                capturedAt: part.header.capturedAt,
              },
            }
          : {}),
      });
      if (result.status !== "done")
        return result.status === "more" ? result : refused(result.reason);
      return attachHeldImage({ ...result.transfer, bytes: result.bytes });
    },
    "workspace.openResource": async (
      { resource }: PluginRuntimeParams<"workspace.openResource">,
      signal,
    ): Promise<WorkspaceOpenResult> => {
      if (signal.aborted) return refused("inactive");
      const route = workspaceResourceDestination(input.mount, input.access(), resource);
      if (route.status !== "open") return route;
      if (input.isShown?.() === false) return refused("inactive");
      try {
        return (await input.open(route.destination))
          ? { status: "completed" }
          : refused("unavailable");
      } catch {
        return { status: "failed" };
      }
    },
    "workspace.readResource": async (
      { resource }: PluginRuntimeParams<"workspace.readResource">,
      signal,
    ): Promise<
      WorkspaceResourceText | WorkspaceActivityRead | { readonly ok: false; readonly code: string }
    > => {
      const access = input.access();
      if (!workspacePanelOwnsResource(input.mount, access, resource))
        return { ok: false, code: "forbidden" };
      if (resource.kind === "diff" || resource.kind === "command") {
        if (!input.readActivity) return { ok: false, code: "unavailable" };
        const read = await input.readActivity(resource, signal);
        return signal.aborted ? { ok: false, code: "cancelled" } : read;
      }
      if (resource.kind !== "file") return { ok: false, code: "unavailable" };
      if (!access.canReadFiles) return { ok: false, code: "forbidden" };
      if (!isWorkspaceCheckoutPath(resource.path)) return { ok: false, code: "unavailable" };
      const read = await input.readFile(resource, signal);
      if (signal.aborted) return { ok: false, code: "cancelled" };
      if (read === null) return { ok: false, code: "unavailable" };
      // The viewer shows what fits one bridge message and says the rest is missing.
      const fits = read.text.length <= WORKSPACE_RESOURCE_TEXT_LIMIT;
      return {
        ok: true,
        name: resource.path,
        text: fits ? read.text : read.text.slice(0, WORKSPACE_RESOURCE_TEXT_LIMIT),
        truncated: read.truncated || !fits,
      };
    },
    "workspace.attachObservation": async (
      { observation }: PluginRuntimeParams<"workspace.attachObservation">,
      signal,
    ): Promise<WorkspaceOpenResult> => {
      if (signal.aborted) return refused("inactive");
      if (observation.image) {
        // A relayed frame attaches by reference: its original bytes never cross the bridge again.
        const frame = input.media?.frames.take(observation.image.frameId, observation.resource);
        if (!frame) return refused("stale-observation");
        return attachHeldImage({
          observationId: observation.id,
          label: observation.label,
          resource: observation.resource,
          mimeType: frame.mimeType,
          bytes: frame.bytes,
          capturedAt: frame.capturedAt,
        });
      }
      if (!input.attach) return refused("unavailable");
      const file = workspaceObservationAttachment({
        id: observation.id,
        label: observation.label,
        resource: observation.resource,
        text: observation.text,
        suffix: observation.truncated
          ? (input.attachSuffix?.excerpt ?? "Excerpt")
          : (input.attachSuffix?.context ?? "Context"),
      });
      const denied = workspaceAttachAdmission(input.mount, input.access(), {
        resource: observation.resource,
        body: file.body,
      });
      if (denied) return denied;
      try {
        return (await input.attach(file)) ? { status: "completed" } : { status: "failed" };
      } catch {
        return { status: "failed" };
      }
    },
    "workspace.openSource": async (
      { location }: PluginRuntimeParams<"workspace.openSource">,
      signal,
    ): Promise<WorkspaceOpenResult> => {
      if (signal.aborted) return refused("inactive");
      const checked = workspaceSourceDestination(input.mount, input.access(), location, "unread");
      if (checked !== "read") return checked as WorkspaceOpenResult;
      const read =
        location.kind === "workspace"
          ? input.readSource
            ? await input.readSource({ threadId: location.threadId, path: location.path }, signal)
            : null
          : input.readRevision
            ? await input.readRevision(workspaceRevisionInput(input.mount, location), signal)
            : null;
      if (signal.aborted) return refused("inactive");
      // The panel's scope is read again: it may have changed while the source was read.
      const route = workspaceSourceDestination(input.mount, input.access(), location, read);
      if (route === "read" || route.status !== "open") return route as WorkspaceOpenResult;
      // Checked after the read too: Back may have removed the panel while it ran.
      if (input.isShown?.() === false) return refused("inactive");
      try {
        return (await input.open(route.destination))
          ? { status: "completed" }
          : refused("unavailable");
      } catch {
        return { status: "failed" };
      }
    },
    "workspace.startTurn": async (
      { text }: PluginRuntimeParams<"workspace.startTurn">,
      signal,
    ): Promise<WorkspaceTurnAnswer> => {
      if (signal.aborted || input.isShown?.() === false)
        return { status: "refused", reason: "inactive" };
      const message = text.trim();
      if (!input.startTurn || input.mount.scope.threadId === "" || message === "")
        return { status: "refused", reason: "unavailable" };
      // Two taps before the thread reads as busy would otherwise start two turns.
      if (turnsStarting.has(input.mount)) return { status: "refused", reason: "busy" };
      turnsStarting.add(input.mount);
      try {
        return await input.startTurn(message);
      } catch {
        return { status: "failed" };
      } finally {
        turnsStarting.delete(input.mount);
      }
    },
    "workspace.watchFrames": async ({ resource }, signal, feed) => {
      const frames = input.frames;
      if (resource.kind !== "preview" && resource.kind !== "device")
        return { ok: false, code: "unavailable" };
      const allowed = (): WorkspaceFramePermission =>
        workspacePanelOwnsResource(input.mount, input.access(), resource) &&
        frames !== undefined &&
        frames.permitted(resource);
      if (!workspacePanelOwnsResource(input.mount, input.access(), resource))
        return { ok: false, code: "forbidden" };
      if (frames === undefined) return { ok: false, code: "unavailable" };
      // Clients rebuild handlers each render; the mount is the same for the page's whole life.
      const watching = frameWatches.get(input.mount) ?? 0;
      if (watching >= WORKSPACE_FRAME_MAX_WATCHES) return { ok: false, code: "busy" };
      frameWatches.set(input.mount, watching + 1);
      try {
        return await relayWorkspaceFrames({
          resource,
          signal,
          feed,
          open: frames.open,
          permitted: allowed,
          ...(frames.watch
            ? { watch: (recheck: () => void) => frames.watch!(resource, recheck) }
            : {}),
          // A capture of a relayed image attaches these bytes by reference, not by upload.
          ...(input.media
            ? { put: (frame) => input.media!.frames.put({ resource, ...frame }) }
            : {}),
        });
      } finally {
        frameWatches.set(input.mount, (frameWatches.get(input.mount) ?? 1) - 1);
      }
    },
  };
}

/** What a client gives a workspace panel: its platform services, read per request. */
export type WorkspacePanelServices = Omit<Parameters<typeof workspacePanelHandlers>[0], "mount">;

const WORKSPACE_METHODS = [
  "workspace.openResource",
  "workspace.readResource",
  "workspace.watchFrames",
  "workspace.attachObservation",
  "workspace.imagePart",
  "workspace.openSource",
  "workspace.startTurn",
] as const satisfies ReadonlyArray<PluginRuntimeMethod>;

/**
 * Whether a panel may make this call: it opens, reads, attaches or reveals only what is in its own
 * environment, and its handlers then check its threads and grants. Later image parts name only
 * their transfer, which the first part's checks admitted.
 */
function workspacePanelAdmits(
  mount: PluginRuntimeMount,
  method: PluginRuntimeMethod,
  params: unknown,
): boolean {
  if (mount.surface !== "workspace.panel") return false;
  const { environmentId } = mount.scope;
  if (method === "workspace.startTurn") return mount.turns === true;
  if (method === "workspace.imagePart") {
    const { header } = params as PluginRuntimeParams<"workspace.imagePart">;
    return header === undefined || header.observation.resource.environmentId === environmentId;
  }
  const named =
    method === "workspace.attachObservation"
      ? (params as PluginRuntimeParams<"workspace.attachObservation">).observation.resource
      : method === "workspace.openSource"
        ? (params as PluginRuntimeParams<"workspace.openSource">).location
        : (params as PluginRuntimeParams<"workspace.openResource">).resource;
  return named.environmentId === environmentId;
}

/** The workspace panel capability: one admission rule, and handlers from a client's services. */
export const workspacePanelCapability: PluginCapability<WorkspacePanelServices> = {
  id: "workspace.panel",
  methods: WORKSPACE_METHODS,
  admits: workspacePanelAdmits,
  handlers: (mount, services) =>
    mount.surface === "workspace.panel" && services !== undefined
      ? workspacePanelHandlers({ mount: mount as WorkspacePanelMount, ...services })
      : {},
};
