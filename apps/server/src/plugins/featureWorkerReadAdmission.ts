import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

/** Structurally assignable from `OrchestrationV2AppThread`. */
export interface AdmissionThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly lineage: {
    readonly parentThreadId: ThreadId | null;
    readonly relationshipToParent: "fork" | "subagent" | null;
    readonly rootThreadId: ThreadId;
    readonly sideChat?: boolean | undefined;
  };
  readonly forkedFrom: { readonly type: string } | null;
  readonly createdAt: { readonly epochMilliseconds: number };
  readonly branch: string | null;
  readonly archivedAt: unknown;
  readonly deletedAt: unknown;
  readonly worktreePath: string | null;
}

/** Structurally assignable from `ProjectStore.ProjectRow`. */
export interface AdmissionProject {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly createdAt: string;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
}

/** One exact operation of one activated release generation. */
export interface WorkerOperationRef {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly generation: string;
  readonly operationId: string;
  readonly operationVersion: string;
}

/**
 * What lets an invocation read in a descendant's checkout. Only a local first hop may do so,
 * only for the operation it was admitted for, and only when that release declared the read.
 */
export interface DescendantReadConsent {
  /** How the invoking request reached this host. Descendant and peer invocations cannot read on. */
  readonly hop: "local" | "descendant" | "peer";
  /** The operation the invoking request was admitted for. */
  readonly admitted: WorkerOperationRef;
  /** The operation the descendant read names. It must be exactly the admitted one. */
  readonly requested: WorkerOperationRef;
  /** The admitted release declares `descendantRead: true` for this operation. */
  readonly declared: boolean;
}

export type WorkerReadRefusal =
  | "forbidden"
  | "invalid-scope"
  | "archived"
  | "not-paired"
  | "not-consented"
  | "second-hop"
  | "incompatible";

export type WorkerReadAdmission =
  | { readonly admitted: true; readonly checkout: string }
  | { readonly admitted: false; readonly reason: WorkerReadRefusal };

export interface WorkerReadAdmissionInput {
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly environmentId: EnvironmentId;
  readonly requestedEnvironmentId: EnvironmentId;
  readonly project: AdmissionProject;
  readonly invoking: AdmissionThread;
  /** A descendant whose checkout the worker should read instead of the invoking thread's. */
  readonly target?: AdmissionThread;
  /** Required with `target`. */
  readonly consent?: DescendantReadConsent;
  /** Current thread records by id, as the canonical store holds them. */
  readonly ancestry: (id: ThreadId) => AdmissionThread | undefined;
}

export const MAX_PAIRED_ANCESTRY_LINKS = 64;

const refuse = (reason: WorkerReadRefusal) => ({ admitted: false, reason }) as const;

const sameOperation = (a: WorkerOperationRef, b: WorkerOperationRef) =>
  a.pluginId === b.pluginId &&
  a.releaseId === b.releaseId &&
  a.generation === b.generation &&
  a.operationId === b.operationId &&
  a.operationVersion === b.operationVersion;

/** A stored record still names the thread an invocation was admitted for. */
export const sameAdmittedThread = (latest: AdmissionThread, admitted: AdmissionThread) =>
  latest.id === admitted.id &&
  latest.projectId === admitted.projectId &&
  latest.createdAt.epochMilliseconds === admitted.createdAt.epochMilliseconds &&
  latest.worktreePath === admitted.worktreePath &&
  latest.branch === admitted.branch &&
  latest.lineage.parentThreadId === admitted.lineage.parentThreadId &&
  latest.lineage.rootThreadId === admitted.lineage.rootThreadId;

/**
 * Decides whether a feature handler may query a project worker in the invoking thread's checkout
 * or, when `target` is given, in a subagent descendant's checkout the invoking thread may see.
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

  const { consent } = input;
  if (consent === undefined) return refuse("not-consented");
  if (consent.hop !== "local") return refuse("second-hop");
  if (!sameOperation(consent.admitted, consent.requested)) return refuse("incompatible");
  if (!consent.declared) return refuse("not-consented");
  if (target.deletedAt !== null || target.projectId !== project.projectId)
    return refuse("invalid-scope");
  if (target.archivedAt !== null) return refuse("archived");
  if (!isPairedDescendant(invoking, target, input.ancestry)) return refuse("not-paired");
  return { admitted: true, checkout: target.worktreePath ?? project.workspaceRoot };
}

/**
 * Walks `target`'s whole parent chain to its declared root. Every link must be a subagent link
 * that shares the invoking thread's root; the invoking thread must appear strictly above `target`
 * as the record it was admitted with; and the chain must end at that root within the link bound,
 * so a cycle or a fork, side chat or run fork cannot confer access.
 */
function isPairedDescendant(
  invoking: AdmissionThread,
  target: AdmissionThread,
  ancestry: (id: ThreadId) => AdmissionThread | undefined,
): boolean {
  const rootThreadId = invoking.lineage.rootThreadId;
  if (target.id === invoking.id) return false;
  const seen = new Set<ThreadId>();
  let node = target;
  let reachedInvoking = false;
  for (let links = 0; ; links++) {
    const { lineage } = node;
    if (
      seen.has(node.id) ||
      node.projectId !== target.projectId ||
      lineage.rootThreadId !== rootThreadId
    )
      return false;
    seen.add(node.id);
    if (node.id === invoking.id) {
      if (!sameAdmittedThread(node, invoking) || node.deletedAt !== null) return false;
      reachedInvoking = true;
    } else if (
      // A deleted or archived thread between the two hides its subtree, so it breaks the pairing.
      !reachedInvoking &&
      (node.deletedAt !== null || node.archivedAt !== null)
    ) {
      return false;
    }
    if (node.id === rootThreadId)
      return (
        reachedInvoking && lineage.parentThreadId === null && lineage.relationshipToParent === null
      );
    if (
      lineage.relationshipToParent !== "subagent" ||
      lineage.sideChat === true ||
      node.forkedFrom?.type === "run" ||
      lineage.parentThreadId === null ||
      links >= MAX_PAIRED_ANCESTRY_LINKS
    )
      return false;
    const parent = ancestry(lineage.parentThreadId);
    if (parent?.id !== lineage.parentThreadId) return false;
    node = parent;
  }
}
