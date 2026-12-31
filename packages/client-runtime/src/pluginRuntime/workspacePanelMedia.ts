import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { type WorkspaceResource, workspaceResourceKey } from "@t3tools/plugin-api/activity";

import {
  WORKSPACE_IMAGE_MIME_TYPES,
  WORKSPACE_IMAGE_PART_BYTES,
} from "./workspacePanelProtocol.ts";

/** How long a relayed frame can still be attached by reference, and how many are kept per resource. */
export const WORKSPACE_FRAME_TTL_MS = 60_000;
export const WORKSPACE_FRAMES_PER_RESOURCE = 4;
/** How long a transfer may wait between parts, and how many a panel runs at once. */
export const WORKSPACE_TRANSFER_IDLE_MS = 30_000;
export const WORKSPACE_TRANSFERS_AT_ONCE = 2;
/** The largest image a panel attaches: what desktop's draft and a provider take. */
export const WORKSPACE_IMAGE_MAX_BYTES = PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;

export type WorkspaceImageMime = (typeof WORKSPACE_IMAGE_MIME_TYPES)[number];

export interface WorkspaceHeldImage {
  readonly resource: WorkspaceResource;
  readonly mimeType: WorkspaceImageMime;
  readonly bytes: Uint8Array;
  readonly capturedAt: string;
}

/** What a transfer attaches once its last part arrives. */
export interface WorkspaceImageTransfer {
  readonly observationId: string;
  readonly label: string;
  readonly resource: WorkspaceResource;
  readonly mimeType: WorkspaceImageMime;
  readonly totalBytes: number;
  readonly capturedAt: string;
}

type PartResult =
  | { readonly status: "more" }
  | {
      readonly status: "done";
      readonly transfer: WorkspaceImageTransfer;
      readonly bytes: Uint8Array;
    }
  | { readonly status: "refused"; readonly reason: "stale-observation" | "unavailable" };

/**
 * The images one mounted panel can attach without sending their bytes through one bridge message:
 * frames the host relayed to the page, held by reference, and images the page sends in parts. It
 * belongs to one mount: a switched panel, a remount after a lost grant or leaving the screen disposes
 * it, and every reference and transfer it held stops resolving.
 */
export function createWorkspacePanelMedia(options?: { readonly now?: () => number }) {
  const now = options?.now ?? Date.now;
  let disposed = false;
  let nextFrame = 0;
  const frames = new Map<
    string,
    WorkspaceHeldImage & { readonly key: string; readonly heldAt: number }
  >();
  const transfers = new Map<
    string,
    {
      readonly header: WorkspaceImageTransfer;
      readonly parts: Uint8Array[];
      received: number;
      touchedAt: number;
    }
  >();

  const expire = () => {
    const time = now();
    for (const [id, frame] of frames)
      if (time - frame.heldAt > WORKSPACE_FRAME_TTL_MS) frames.delete(id);
    for (const [id, transfer] of transfers)
      if (time - transfer.touchedAt > WORKSPACE_TRANSFER_IDLE_MS) transfers.delete(id);
  };

  return {
    frames: {
      /** Holds a frame the host is relaying to the page; the page names it by the returned id. */
      put(frame: WorkspaceHeldImage): string | null {
        if (disposed || frame.bytes.byteLength === 0) return null;
        if (frame.bytes.byteLength > WORKSPACE_IMAGE_MAX_BYTES) return null;
        expire();
        const id = `frame-${++nextFrame}`;
        const key = workspaceResourceKey(frame.resource);
        frames.set(id, { ...frame, key, heldAt: now() });
        const sameResource = [...frames].filter(([, held]) => held.key === key);
        for (const [old] of sameResource.slice(0, -WORKSPACE_FRAMES_PER_RESOURCE))
          frames.delete(old);
        return id;
      },
      /** The frame's original bytes, once, if this mount still holds it for that resource. */
      take(frameId: string, resource: WorkspaceResource): WorkspaceHeldImage | null {
        if (disposed) return null;
        expire();
        const frame = frames.get(frameId);
        if (frame === undefined || frame.key !== workspaceResourceKey(resource)) return null;
        frames.delete(frameId);
        return {
          resource: frame.resource,
          mimeType: frame.mimeType,
          bytes: frame.bytes,
          capturedAt: frame.capturedAt,
        };
      },
    },
    /**
     * Takes one part of an image the page sends in order. The first names the image and its size,
     * within the desktop limit; each part fits one bridge message; the last completes it.
     */
    part(input: {
      readonly transferId: string;
      readonly offset: number;
      readonly bytes: Uint8Array;
      readonly header?: WorkspaceImageTransfer;
    }): PartResult {
      if (disposed) return { status: "refused", reason: "stale-observation" };
      expire();
      if (input.bytes.byteLength === 0 || input.bytes.byteLength > WORKSPACE_IMAGE_PART_BYTES)
        return { status: "refused", reason: "unavailable" };
      let transfer = transfers.get(input.transferId);
      if (input.offset === 0) {
        const header = input.header;
        if (
          transfer !== undefined ||
          header === undefined ||
          header.totalBytes <= 0 ||
          header.totalBytes > WORKSPACE_IMAGE_MAX_BYTES ||
          transfers.size >= WORKSPACE_TRANSFERS_AT_ONCE
        )
          return { status: "refused", reason: "unavailable" };
        transfer = { header, parts: [], received: 0, touchedAt: now() };
        transfers.set(input.transferId, transfer);
      } else if (transfer === undefined || input.header !== undefined) {
        return { status: "refused", reason: "stale-observation" };
      }
      if (
        input.offset !== transfer.received ||
        transfer.received + input.bytes.byteLength > transfer.header.totalBytes
      ) {
        transfers.delete(input.transferId);
        return { status: "refused", reason: "unavailable" };
      }
      transfer.parts.push(input.bytes);
      transfer.received += input.bytes.byteLength;
      transfer.touchedAt = now();
      if (transfer.received < transfer.header.totalBytes) return { status: "more" };
      transfers.delete(input.transferId);
      const bytes = new Uint8Array(transfer.header.totalBytes);
      let at = 0;
      for (const part of transfer.parts) {
        bytes.set(part, at);
        at += part.byteLength;
      }
      return { status: "done", transfer: transfer.header, bytes };
    },
    dispose() {
      disposed = true;
      frames.clear();
      transfers.clear();
    },
  };
}

export type WorkspacePanelMedia = ReturnType<typeof createWorkspacePanelMedia>;

/**
 * The media of whichever panel mount a screen shows now. Asking for another identity (another
 * panel, release or grant) disposes the previous mount's media first, so its frame references and
 * transfers stop resolving; `dispose` ends the last one when the screen goes away.
 */
export function createWorkspacePanelMediaHolder(
  create: () => WorkspacePanelMedia = createWorkspacePanelMedia,
) {
  let current: { readonly identity: string | null; readonly media: WorkspacePanelMedia } | null =
    null;
  return {
    for(identity: string | null): WorkspacePanelMedia {
      if (current?.identity === identity) return current.media;
      current?.media.dispose();
      current = { identity, media: create() };
      return current.media;
    },
    dispose() {
      current?.media.dispose();
      current = null;
    },
  };
}
