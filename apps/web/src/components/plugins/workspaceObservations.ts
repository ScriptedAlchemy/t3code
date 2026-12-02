import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import {
  workspaceResourceKey,
  type ActivityScope,
  type WorkspaceActionResult,
  type WorkspaceObservation,
  type WorkspaceResource,
} from "@t3tools/plugin-api/ui";

export const WORKSPACE_CAPTURE_LIMIT = 32_768;
const MAX_MOUNTED_CAPTURES = 8;

export interface WorkspaceImageCapture {
  readonly blob: Blob;
  readonly capturedAt: string;
}

export interface WorkspaceCapture {
  readonly observation: WorkspaceObservation;
  readonly text: string;
  readonly truncated: boolean;
  readonly connection: object;
  readonly image?: WorkspaceImageCapture;
}

/** Content stays in this mounted host owner; plugins receive only a revocable reference. */
export function createWorkspaceObservationOwner(scope: ActivityScope) {
  const captures = new Map<
    string,
    { readonly capture: WorkspaceCapture; readonly isCurrent?: () => boolean }
  >();
  let active = true;
  return {
    isActive: () => active,
    capture(input: {
      readonly id: string;
      readonly label: string;
      readonly resource: WorkspaceResource;
      readonly text: string;
      readonly selectionText?: string;
      readonly truncated?: boolean;
      readonly connection: object;
      readonly image?: WorkspaceImageCapture;
      readonly isCurrent?: () => boolean;
    }): WorkspaceCapture | null {
      if (!active || input.resource.environmentId !== scope.environmentId) return null;
      if (
        input.image &&
        (input.image.blob.size === 0 ||
          input.image.blob.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ||
          !["image/png", "image/jpeg"].includes(input.image.blob.type))
      )
        return null;
      const observation: WorkspaceObservation = Object.freeze({
        id: input.id,
        label: input.label.slice(0, 512),
        resource: Object.freeze({ ...input.resource }),
        ...(input.selectionText === undefined
          ? {}
          : { selectionText: input.selectionText.slice(0, WORKSPACE_CAPTURE_LIMIT) }),
      });
      const capture: WorkspaceCapture = {
        observation,
        text: input.text.slice(0, WORKSPACE_CAPTURE_LIMIT),
        truncated: input.truncated === true || input.text.length > WORKSPACE_CAPTURE_LIMIT,
        connection: input.connection,
        ...(input.image === undefined ? {} : { image: input.image }),
      };
      if (captures.size >= MAX_MOUNTED_CAPTURES) {
        const oldest = captures.keys().next().value;
        if (oldest !== undefined) captures.delete(oldest);
      }
      captures.set(input.id, {
        capture,
        ...(input.isCurrent === undefined ? {} : { isCurrent: input.isCurrent }),
      });
      return capture;
    },
    revoke(id: string) {
      captures.delete(id);
    },
    resolve(
      observation: WorkspaceObservation,
      current: {
        readonly scope: ActivityScope;
        readonly connection: object | null;
        readonly canAttach: boolean;
        readonly resourceAllowed: (resource: WorkspaceResource) => boolean;
      },
    ): WorkspaceCapture | WorkspaceActionResult {
      if (!active || current.connection === null) return { status: "refused", reason: "inactive" };
      if (
        current.scope.environmentId !== scope.environmentId ||
        current.scope.projectId !== scope.projectId ||
        current.scope.threadId !== scope.threadId ||
        !current.resourceAllowed(observation.resource)
      )
        return { status: "refused", reason: "scope-mismatch" };
      if (!current.canAttach) return { status: "refused", reason: "permission-denied" };
      const record = captures.get(observation.id);
      const capture = record?.capture;
      if (
        capture === undefined ||
        record?.isCurrent?.() === false ||
        capture.connection !== current.connection ||
        capture.observation.label !== observation.label ||
        capture.observation.selectionText !== observation.selectionText ||
        workspaceResourceKey(capture.observation.resource) !==
          workspaceResourceKey(observation.resource)
      )
        return { status: "refused", reason: "stale-observation" };
      return capture;
    },
    resume() {
      active = true;
    },
    dispose() {
      active = false;
      captures.clear();
    },
  };
}
