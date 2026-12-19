import { threadIssueKeyOf } from "@t3tools/contracts";
import {
  FeatureServiceError,
  type FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { IssueService } from "../issue/IssueService.ts";
import type { ProjectRow, ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";

const limit = 24;
const unavailable = () => new FeatureServiceError({ reason: "unavailable" });

/** The invocation owns the live permission and caller checks. */
export function readOpenIssues(
  project: Pick<ProjectRow, "projectId" | "createdAt" | "workspaceRoot">,
  projects: Pick<ProjectStoreV2["Service"], "get">,
  service: Pick<IssueService["Service"], "list">,
  isCurrent: Effect.Effect<boolean>,
): NonNullable<FeatureServiceInvocation["Service"]["readOpenIssues"]> {
  const { projectId, createdAt, workspaceRoot } = project;
  const verifyProject = Effect.gen(function* () {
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
  });

  return Effect.gen(function* () {
    yield* verifyProject;
    const page = yield* service
      .list({ projectId, state: "open", sort: "updated", limit })
      .pipe(Effect.mapError(unavailable));
    if (!page.trackers.some((tracker) => tracker.configured)) return yield* unavailable();

    let partial =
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
    yield* verifyProject;
    return { issues, partial, observedAt };
  });
}
