import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";

/** Structurally assignable from `OrchestrationV2AppThread` and the projection thread shell. */
export interface AdmissionThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly lineage: { readonly parentThreadId: ThreadId | null };
  readonly archivedAt: unknown;
  readonly deletedAt: unknown;
  readonly worktreePath: string | null;
}

/** Structurally assignable from `ProjectStore.ProjectRow`. */
export interface AdmissionProject {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
}

export type WorkerReadAdmission =
  | { readonly admitted: true; readonly checkout: string }
  | {
      readonly admitted: false;
      readonly reason: "forbidden" | "invalid-scope" | "archived" | "not-paired";
    };

export interface WorkerReadAdmissionInput {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly environmentId: EnvironmentId;
  readonly requestedEnvironmentId: EnvironmentId;
  readonly project: AdmissionProject;
  readonly invoking: AdmissionThread;
  /** A paired descendant whose checkout the worker should read instead of the invoking thread's. */
  readonly target?: AdmissionThread;
  readonly ancestry: (id: ThreadId) => AdmissionThread | undefined;
}

export const MAX_PAIRED_ANCESTRY_LINKS = 64;

const refuse = (reason: Extract<WorkerReadAdmission, { admitted: false }>["reason"]) =>
  ({ admitted: false, reason }) as const;

/**
 * Decides whether a feature handler may query a project worker in the invoking thread's checkout
 * or, when `target` is given, in a descendant thread's checkout the invoking thread may see.
 */
export function admitWorkerRead(input: WorkerReadAdmissionInput): WorkerReadAdmission {
  const { project, invoking, target } = input;
  if (
    !input.scopes.includes(AuthOrchestrationReadScope) ||
    !input.scopes.includes(AuthFilesystemReadScope)
  )
    return refuse("forbidden");
  if (
    input.requestedEnvironmentId !== input.environmentId ||
    project.deletedAt !== null ||
    invoking.deletedAt !== null ||
    invoking.projectId !== project.projectId
  )
    return refuse("invalid-scope");
  if (project.archivedAt !== null || invoking.archivedAt !== null) return refuse("archived");
  if (target === undefined)
    return { admitted: true, checkout: invoking.worktreePath ?? project.workspaceRoot };

  if (target.deletedAt !== null || target.projectId !== project.projectId)
    return refuse("invalid-scope");
  if (target.archivedAt !== null) return refuse("archived");
  if (!isPairedDescendant(invoking, target, input.ancestry)) return refuse("not-paired");
  return { admitted: true, checkout: target.worktreePath ?? project.workspaceRoot };
}

/**
 * Walks `target`'s whole parent chain to its root. The invoking thread must appear strictly above
 * `target`, and the chain must end at a root within the link bound, so a cycle through the
 * invoking thread cannot make two threads descendants of each other.
 */
function isPairedDescendant(
  invoking: AdmissionThread,
  target: AdmissionThread,
  ancestry: (id: ThreadId) => AdmissionThread | undefined,
): boolean {
  const seen = new Set<ThreadId>([target.id]);
  let parentId = target.lineage.parentThreadId;
  let reachedInvoking = false;
  for (let links = 1; parentId !== null; links++) {
    if (links > MAX_PAIRED_ANCESTRY_LINKS || seen.has(parentId)) return false;
    seen.add(parentId);
    if (parentId === invoking.id) {
      reachedInvoking = true;
      parentId = invoking.lineage.parentThreadId;
      continue;
    }
    const parent = ancestry(parentId);
    if (parent?.id !== parentId) return false;
    // A deleted or moved thread between the two hides its subtree, so it breaks the pairing.
    if (!reachedInvoking && (parent.deletedAt !== null || parent.projectId !== target.projectId))
      return false;
    parentId = parent.lineage.parentThreadId;
  }
  return reachedInvoking;
}
