import { threadIssueKeyOf } from "@t3tools/contracts/issue";
import {
  FeatureServiceError,
  type FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { IssueService } from "../issue/IssueService.ts";
import type { ProjectRow, ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { FeatureProjectRepositories } from "./FeatureProjectRepositories.ts";

const limit = 24;
const unavailable = () => new FeatureServiceError({ reason: "unavailable" });

type AdmittedProject = Pick<ProjectRow, "projectId" | "createdAt" | "workspaceRoot">;

/** Fails unless the invocation is current and the project is still the admitted, unarchived one. */
export const verifyAdmittedProject = Effect.fn("verifyAdmittedProject")(function* (
  { projectId, createdAt, workspaceRoot }: AdmittedProject,
  projects: Pick<ProjectStoreV2["Service"], "get">,
  isCurrent: Effect.Effect<boolean>,
) {
  if (!(yield* isCurrent)) return yield* unavailable();
  const latest = yield* projects.get(projectId).pipe(Effect.mapError(unavailable));
  if (
    Option.isNone(latest) ||
    latest.value.projectId !== projectId ||
    latest.value.archivedAt !== null ||
    latest.value.deletedAt !== null ||
    latest.value.createdAt !== createdAt ||
    latest.value.workspaceRoot !== workspaceRoot ||
    !(yield* isCurrent)
  ) {
    return yield* unavailable();
  }
  return latest.value;
});

/** The invocation owns the live permission and caller checks. */
export function readOpenIssues(
  project: AdmittedProject,
  projects: Pick<ProjectStoreV2["Service"], "get">,
  service: Pick<IssueService["Service"], "list">,
  /** Absent when the host reads no project folders for plugins. */
  repositories: Pick<FeatureProjectRepositories["Service"], "readableFolders"> | undefined,
  isCurrent: Effect.Effect<boolean>,
  withholdOthers = true,
): NonNullable<FeatureServiceInvocation["Service"]["readOpenIssues"]> {
  const { projectId } = project;
  const verifyProject = verifyAdmittedProject(project, projects, isCurrent);

  return Effect.gen(function* () {
    const before = yield* verifyProject;
    // Only the project's own folder names a repository here. Its issues are read for the very
    // checkout that was proven, and given out only if the folder is still that checkout.
    const look = repositories?.readableFolders(before, true, withholdOthers).pipe(
      Effect.map(({ folders }) => folders.get(before.workspaceRoot) ?? null),
      Effect.mapError(unavailable),
    );
    const checkout = look ? yield* look : null;
    const page = yield* service
      .list({ projectId, state: "open", sort: "updated", limit }, checkout)
      .pipe(Effect.mapError(unavailable));
    if (!page.trackers.some((tracker) => tracker.configured)) return yield* unavailable();

    let partial =
      checkout === null ||
      page.errors.length > 0 ||
      page.trackers.some((tracker) => !tracker.configured) ||
      Object.keys(page.nextCursors).length > 0;
    const issues = [];
    const seen = new Set<string>();
    for (const row of page.entries) {
      if (
        row.projectId !== projectId ||
        row.state.category !== "open" ||
        row.scope.length > 256 ||
        row.host.length > 256 ||
        row.key.length > 128 ||
        row.displayKey.length > 128
      ) {
        partial = true;
        continue;
      }
      const identity = threadIssueKeyOf(row);
      if (seen.has(identity)) continue;
      if (issues.length === limit) {
        partial = true;
        break;
      }
      seen.add(identity);
      issues.push({
        tracker: row.tracker,
        host: row.host,
        scope: row.scope,
        key: row.key,
        displayKey: row.displayKey,
        title: row.title.slice(0, 240),
        stateName: row.state.name.slice(0, 64),
      });
    }
    if (issues.length === 0 && page.errors.length > 0) return yield* unavailable();
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    if (look && (yield* look)?.key !== checkout?.key) return yield* unavailable();
    yield* verifyProject;
    return { issues, partial, observedAt };
  });
}
