import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  admitWorkerRead,
  MAX_PAIRED_ANCESTRY_LINKS,
  sameAdmittedThread,
  type AdmissionProject,
  type AdmissionThread,
  type WorkerReadAdmission,
  type WorkerReadAdmissionInput,
} from "./featureWorkerReadAdmission.ts";

export class WorkerReadAuthorityError extends Schema.TaggedError<WorkerReadAuthorityError>()(
  "WorkerReadAuthorityError",
  { reason: Schema.Literals(["stale", "store"]) },
) {}

/** Reads the canonical project and thread records; a miss is null. */
export interface WorkerReadRecords<E> {
  readonly findThread: (id: ThreadId) => Effect.Effect<AdmissionThread | null, E>;
  readonly findProject: (id: ProjectId) => Effect.Effect<AdmissionProject | null, E>;
  /** False once the invocation, activation or principal that asked has ended. */
  readonly isCurrent: () => boolean;
}

export type WorkerReadRequest = Omit<WorkerReadAdmissionInput, "ancestry">;

const store = () => new WorkerReadAuthorityError({ reason: "store" });
const stale = () => new WorkerReadAuthorityError({ reason: "stale" });

/**
 * Loads `start`'s parent chain from the store, keyed by the id each row was requested under.
 * Stops at a root, a repeat, a miss or one row past the link bound, which admission refuses.
 */
const loadThreadAncestry = Effect.fn("FeatureWorkerAncestry.loadThreadAncestry")(function* <E>(
  findThread: WorkerReadRecords<E>["findThread"],
  start: AdmissionThread,
) {
  const rows = new Map<ThreadId, AdmissionThread>();
  let parentId = start.lineage.parentThreadId;
  while (
    parentId !== null &&
    parentId !== start.id &&
    !rows.has(parentId) &&
    rows.size <= MAX_PAIRED_ANCESTRY_LINKS
  ) {
    const row = yield* findThread(parentId);
    if (row === null) break;
    rows.set(parentId, row);
    parentId = row.lineage.parentThreadId;
  }
  return rows as ReadonlyMap<ThreadId, AdmissionThread>;
});

/** Admits a worker read with the target's ancestry as the store holds it now. */
const admitWorkerReadFromStore = <E>(
  findThread: WorkerReadRecords<E>["findThread"],
  request: WorkerReadRequest,
): Effect.Effect<WorkerReadAdmission, E> =>
  request.target === undefined
    ? Effect.sync(() => admitWorkerRead({ ...request, ancestry: () => undefined }))
    : loadThreadAncestry(findThread, request.target).pipe(
        Effect.map((rows) => admitWorkerRead({ ...request, ancestry: (id) => rows.get(id) })),
      );

export interface WorkerReadAuthority {
  readonly admission: WorkerReadAdmission;
  /**
   * Fails unless the invocation is still current and the project, invoking thread and target
   * are the records it was admitted with, still paired through the same checkout. Run it before
   * a worker query and again after its reply.
   */
  readonly verify: Effect.Effect<void, WorkerReadAuthorityError>;
}

/**
 * Admits a worker read in the invoking thread's checkout or a descendant's, and returns the
 * recheck that binds later queries to the same admission.
 */
export const authorizeWorkerRead = Effect.fn("FeatureWorkerAncestry.authorizeWorkerRead")(
  function* <E>(
    records: WorkerReadRecords<E>,
    request: WorkerReadRequest,
  ): Effect.fn.Return<WorkerReadAuthority, WorkerReadAuthorityError> {
    if (!records.isCurrent()) return yield* stale();
    const admission = yield* admitWorkerReadFromStore(records.findThread, request).pipe(
      Effect.mapError(store),
    );
    const findThread = (id: ThreadId) => records.findThread(id).pipe(Effect.mapError(store));
    const verify = Effect.gen(function* () {
      if (!admission.admitted || !records.isCurrent()) return yield* stale();
      const project = yield* records
        .findProject(request.project.projectId)
        .pipe(Effect.mapError(store));
      const invoking = yield* findThread(request.invoking.id);
      const target =
        request.target === undefined ? undefined : yield* findThread(request.target.id);
      if (
        project === null ||
        project.createdAt !== request.project.createdAt ||
        project.workspaceRoot !== request.project.workspaceRoot ||
        invoking === null ||
        !sameAdmittedThread(invoking, request.invoking) ||
        target === null ||
        (request.target !== undefined &&
          (target === undefined || !sameAdmittedThread(target, request.target)))
      )
        return yield* stale();
      const latest = yield* admitWorkerReadFromStore(findThread, {
        ...request,
        project,
        invoking,
        ...(target === undefined ? {} : { target }),
      });
      if (!latest.admitted || latest.checkout !== admission.checkout || !records.isCurrent())
        return yield* stale();
    });
    return { admission, verify };
  },
);
