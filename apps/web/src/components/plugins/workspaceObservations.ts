import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  type ActivityScope,
  type WorkspaceActionResult,
  type WorkspaceObservation,
  type WorkspaceResource,
} from "@t3tools/plugin-api/ui";

export const WORKSPACE_CAPTURE_LIMIT = 32_768;
export const WORKSPACE_RETAINED_CAPTURE_COUNT = 8;
/** Room for one maximum-size image beside the text captures of a mounted panel. */
export const WORKSPACE_RETAINED_CAPTURE_BYTES = 16 * 1024 * 1024;

const ACCEPTED_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);
const utf8 = new TextEncoder();

export interface WorkspaceImageCapture {
  readonly blob: Blob;
  readonly capturedAt: string;
  /** The host's name for the exact frame these pixels came from, when the host relayed it. */
  readonly frameRef?: string;
}

export type WorkspaceCapture =
  | {
      readonly observation: WorkspaceObservation;
      readonly text: string;
      readonly truncated: boolean;
      readonly image?: never;
    }
  | {
      readonly observation: WorkspaceObservation;
      readonly image: WorkspaceImageCapture;
    };

type WorkspaceRefusal = Extract<WorkspaceActionResult, { readonly status: "refused" }>;

export interface WorkspaceObservationOwner {
  readonly isActive: () => boolean;
  readonly resume: () => void;
  readonly dispose: () => void;
  /** Recorder: the resource view retains exactly the bytes it displayed. */
  readonly capture: (input: {
    readonly id: string;
    readonly label: string;
    readonly resource: WorkspaceResource;
    readonly text: string;
    readonly selectionText?: string;
    readonly truncated?: boolean;
    readonly connection: object;
    readonly image?: WorkspaceImageCapture;
    readonly isCurrent?: () => boolean;
  }) => WorkspaceCapture | null;
  readonly revoke: (id: string) => void;
  /** Never mutates retained state; a refusal leaves every capture and its eviction order intact. */
  readonly resolve: (
    observation: WorkspaceObservation,
    current: {
      readonly scope: ActivityScope;
      readonly connection: object | null;
      readonly canAttach: boolean;
      readonly resourceAllowed: (resource: WorkspaceResource) => boolean;
    },
  ) => WorkspaceCapture | WorkspaceRefusal;
}

interface RetainedCapture {
  readonly capture: WorkspaceCapture;
  readonly connection: object;
  readonly bytes: number;
  readonly isCurrent: (() => boolean) | undefined;
}

const refuse = (reason: WorkspaceRefusal["reason"]): WorkspaceRefusal =>
  Object.freeze({ status: "refused", reason });

function hasResource(value: unknown): value is { readonly resource: WorkspaceResource } {
  if (typeof value !== "object" || value === null) return false;
  const resource = (value as { readonly resource?: unknown }).resource;
  return typeof resource === "object" && resource !== null;
}

/** Content stays in this mounted host owner; plugins receive only a revocable reference. */
export function createWorkspaceObservationOwner(scope: ActivityScope): WorkspaceObservationOwner {
  // Map iteration order is insertion order, so the first key is always the oldest capture.
  const retained = new Map<string, RetainedCapture>();
  let retainedBytes = 0;
  let active = true;

  const forget = (id: string) => {
    const record = retained.get(id);
    if (record === undefined) return;
    retained.delete(id);
    retainedBytes -= record.bytes;
  };

  return {
    isActive: () => active,
    capture(input) {
      if (!active || input.resource.environmentId !== scope.environmentId) return null;
      const image = input.image;
      if (
        image !== undefined &&
        (image.blob.size === 0 ||
          image.blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ||
          !ACCEPTED_IMAGE_TYPES.has(image.blob.type))
      )
        return null;
      const resource = Object.freeze({ ...input.resource });
      const selectionText = input.selectionText?.slice(0, WORKSPACE_CAPTURE_LIMIT);
      const observation: WorkspaceObservation = Object.freeze({
        id: input.id,
        label: input.label.slice(0, 512),
        resource,
        ...(selectionText === undefined ? {} : { selectionText }),
      });
      let capture: WorkspaceCapture;
      let bytes: number;
      if (image === undefined) {
        const text = input.text.slice(0, WORKSPACE_CAPTURE_LIMIT);
        capture = Object.freeze({
          observation,
          text,
          truncated: input.truncated === true || input.text.length > WORKSPACE_CAPTURE_LIMIT,
        });
        bytes =
          utf8.encode(text).byteLength +
          (selectionText === undefined ? 0 : utf8.encode(selectionText).byteLength);
      } else {
        capture = Object.freeze({
          observation,
          image: Object.freeze({
            blob: image.blob,
            capturedAt: image.capturedAt,
            ...(image.frameRef === undefined ? {} : { frameRef: image.frameRef }),
          }),
        });
        bytes = image.blob.size;
      }
      forget(input.id);
      for (const oldest of retained.keys()) {
        if (
          retained.size < WORKSPACE_RETAINED_CAPTURE_COUNT &&
          retainedBytes + bytes <= WORKSPACE_RETAINED_CAPTURE_BYTES
        )
          break;
        forget(oldest);
      }
      retained.set(input.id, {
        capture,
        connection: input.connection,
        bytes,
        isCurrent: input.isCurrent,
      });
      retainedBytes += bytes;
      return capture;
    },
    revoke: forget,
    resolve(observation, current) {
      if (
        !active ||
        current.scope.environmentId !== scope.environmentId ||
        current.scope.projectId !== scope.projectId ||
        current.scope.threadId !== scope.threadId
      )
        return refuse("inactive");
      if (!hasResource(observation)) return refuse("stale-observation");
      if (
        observation.resource.environmentId !== scope.environmentId ||
        !current.resourceAllowed(observation.resource)
      )
        return refuse("scope-mismatch");
      if (!current.canAttach) return refuse("permission-denied");
      const record = retained.get(observation.id);
      // Only the frozen reference this owner handed out resolves; copies and superseded references cannot.
      if (
        record === undefined ||
        record.capture.observation !== observation ||
        record.isCurrent?.() === false
      )
        return refuse("stale-observation");
      if (current.connection === null || current.connection !== record.connection)
        return refuse("unavailable");
      return record.capture;
    },
    resume() {
      active = true;
    },
    dispose() {
      active = false;
      retained.clear();
      retainedBytes = 0;
    },
  };
}
