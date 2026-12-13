import { type ProjectId, threadIssueKeyOf } from "@t3tools/contracts";
import {
  FeatureServiceError,
  type FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { IssueService } from "../issue/IssueService.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";

const limit = 24;
const unavailable = () => new FeatureServiceError({ reason: "unavailable" });

// Only the host chooses the project, filter and projection. No provider details, URLs,
// authors, comments or pagination tokens cross into the remote.
export function readOpenIssues(
  id: ProjectId,
  projects: Pick<ProjectStoreV2["Service"], "get">,
  service: Pick<IssueService["Service"], "list">,
  current: () => boolean,
): NonNullable<FeatureServiceInvocation["Service"]["readOpenIssues"]> {
  const scope = Effect.gen(function* () {
    if (!current()) return yield* unavailable();
    const project = yield* projects.get(id).pipe(Effect.mapError(unavailable));
    if (
      Option.isNone(project) ||
      project.value.archivedAt !== null ||
      project.value.deletedAt !== null ||
      !current()
    )
      return yield* unavailable();
    return project.value.workspaceRoot;
  });
  return Effect.gen(function* () {
    const root = yield* scope;
    const page = yield* service
      .list({ projectId: id, state: "open", sort: "updated", limit })
      .pipe(Effect.mapError(unavailable));
    if (root !== (yield* scope) || !page.trackers.some((t) => t.configured))
      return yield* unavailable();
    let partial =
      page.errors.length > 0 ||
      page.trackers.some((t) => !t.configured) ||
      Object.keys(page.nextCursors).length > 0;
    const issues = [];
    const seen = new Set<string>();
    for (const row of page.entries) {
      if (
        row.projectId !== id ||
        row.state.category !== "open" ||
        row.scope.length > 256 ||
        row.host.length > 256 ||
        row.key.length > 128 ||
        row.displayKey.length > 128
      ) {
        partial = true;
        continue;
      }
      const key = threadIssueKeyOf(row);
      if (seen.has(key)) continue;
      if (issues.length === limit) {
        partial = true;
        break;
      }
      seen.add(key);
      const { tracker, host, scope: repository, key: issueKey, displayKey } = row;
      issues.push({
        tracker,
        host,
        scope: repository,
        key: issueKey,
        displayKey,
        title: row.title.slice(0, 240),
        stateName: row.state.name.slice(0, 64),
      });
    }
    if (!issues.length && page.errors.length) return yield* unavailable();
    return { issues, partial, observedAt: DateTime.formatIso(yield* DateTime.now) };
  });
}
