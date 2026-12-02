import {
  workspaceResourceKey,
  type ActivityScope,
  type WorkspaceActionResult,
  type WorkspaceObservation,
  type WorkspaceResource,
} from "@t3tools/plugin-api/ui";

export const WORKSPACE_CAPTURE_LIMIT = 32_768;
const MAX_MOUNTED_CAPTURES = 8;

export interface WorkspaceCapture {
  readonly observation: WorkspaceObservation;
  readonly text: string;
  readonly truncated: boolean;
  readonly connection: object;
}

/** Content stays in this mounted host owner; plugins receive only a revocable reference. */
export function createWorkspaceObservationOwner(scope: ActivityScope) {
  const captures = new Map<string, WorkspaceCapture>();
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
    }): WorkspaceCapture | null {
      if (!active || input.resource.environmentId !== scope.environmentId) return null;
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
      };
      if (captures.size >= MAX_MOUNTED_CAPTURES) {
        const oldest = captures.keys().next().value;
        if (oldest !== undefined) captures.delete(oldest);
      }
      captures.set(input.id, capture);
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
      const capture = captures.get(observation.id);
      if (
        capture === undefined ||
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
