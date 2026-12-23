import type { PullRequestListEntry } from "@t3tools/contracts";
import {
  type FeatureOpenPullRequest,
  type FeatureOpenPullRequests,
  FeatureServiceError,
  type FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectRow, ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { sameProjectFolders } from "../workspace/WorkspaceFolders.ts";
import { verifyAdmittedProject } from "./FeatureOpenIssues.ts";
import type { FeatureProjectRepositories } from "./FeatureProjectRepositories.ts";

const limit = 100;
const unavailable = () => new FeatureServiceError({ reason: "unavailable" });
const fullCommit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A host-supplied link is passed on only as a plain web address, never with credentials in it. */
const isPlainWebUrl = (value: string) => {
  const url = value.length <= 2_048 && URL.canParse(value) ? new URL(value) : undefined;
  return (
    url !== undefined &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === ""
  );
};

type OwnFolders = Effect.Success<ReturnType<FeatureProjectRepositories["Service"]["ownFolders"]>>;
const describe = (own: OwnFolders | undefined) =>
  own && [own.withheld, ...[...own.folders].flat()].join("\0");

const repositoryKey = ({
  host,
  repository,
}: {
  readonly host: string;
  readonly repository: string;
}) => JSON.stringify([host, repository]);

const toOpenPullRequest = (row: PullRequestListEntry): FeatureOpenPullRequest | undefined => {
  const headSha = row.headSha?.toLowerCase();
  if (
    row.state !== "open" ||
    row.host.length > 256 ||
    row.repository.length > 512 ||
    row.headBranch.length > 1_024 ||
    row.baseBranch.length > 1_024 ||
    !isPlainWebUrl(row.url)
  ) {
    return undefined;
  }
  return {
    provider: row.provider,
    host: row.host,
    repository: row.repository,
    number: row.number,
    title: row.title.slice(0, 240),
    state: "open",
    isDraft: row.isDraft,
    author: row.author?.login.slice(0, 256) ?? null,
    headBranch: row.headBranch,
    baseBranch: row.baseBranch,
    // Some hosts list an abbreviated commit, which cannot identify a checkout.
    headSha: headSha !== undefined && fullCommit.test(headSha) ? headSha : null,
    url: row.url,
    updatedAt: row.updatedAt,
  };
};

/**
 * The invocation owns the live permission and caller checks. The unfiltered project list shares
 * the host's cached and in-flight read, so plugins asking together cost one request.
 */
export function readOpenPullRequests(
  admitted: Pick<ProjectRow, "projectId" | "createdAt" | "workspaceRoot">,
  projects: Pick<ProjectStoreV2["Service"], "get">,
  service: Pick<PullRequestService["Service"], "list" | "repositoryFolders">,
  /** Absent when the host reads no project folders for plugins. */
  repositories:
    | Pick<FeatureProjectRepositories["Service"], "ownFolders" | "readableFolders">
    | undefined,
  isCurrent: Effect.Effect<boolean>,
): NonNullable<FeatureServiceInvocation["Service"]["readOpenPullRequests"]> {
  const verifyProject = verifyAdmittedProject(admitted, projects, isCurrent);

  const ownFolders = (
    project: ProjectRow,
  ): Effect.Effect<OwnFolders | undefined, FeatureServiceError> =>
    repositories === undefined
      ? Effect.undefined
      : repositories.ownFolders(project).pipe(Effect.mapError(unavailable));

  return Effect.gen(function* () {
    const before = yield* verifyProject;
    // Another project's repository is never asked about, so its failures cannot hint at it either.
    const own = yield* ownFolders(before);
    // The list goes by a remembered repository per folder. This reads the one each folder leads to
    // from the very checkout that was proven, and only a folder that is still that checkout after
    // the list vouches for it.
    const proven = yield* repositories?.readableFolders(before, own?.folders) ?? Effect.undefined;
    const sources = yield* service
      .repositoryFolders(admitted.projectId, proven?.folders)
      .pipe(Effect.mapError(unavailable));
    // Without a withheld folder this is the list T3 itself shows, so all readers share one read.
    const only = own?.withheld ? [...own.folders.keys()] : undefined;
    const page = yield* service.list({ projectId: admitted.projectId, state: "open" }, only).pipe(
      // A plugin may not spend the quota reserved for what the user does.
      Effect.provideService(SourceControlRateLimit.Interactive, false),
      // A host that answered for no repository still says why.
      Effect.catch((error) =>
        error.listResult === undefined ? unavailable() : Effect.succeed(error.listResult),
      ),
      Effect.timeout("30 seconds"),
      Effect.mapError(unavailable),
    );
    if (page.providers.length === 0) return yield* unavailable();

    const failures = new Set<FeatureOpenPullRequests["failures"][number]>(
      page.errors.map((error) => error.reason ?? "failed"),
    );
    if (failures.size === 0 && page.providers.some((provider) => !provider.configured)) {
      failures.add("unsupported");
    }
    const still = yield* repositories?.readableFolders(before, own?.folders) ?? Effect.undefined;
    const vouches = (folder: string) => {
      const key = proven?.folders.get(folder)?.key;
      return proven === undefined || (key !== undefined && key === still?.folders.get(folder)?.key);
    };
    // Several folders can be checkouts of one repository.
    const approved = new Set(
      sources.repositories.filter(({ folders }) => folders.some(vouches)).map(repositoryKey),
    );
    if (
      !sources.wasListed(page) ||
      proven?.complete === false ||
      still?.complete === false ||
      !sources.repositories.every(({ folders }) => folders.every(vouches))
    ) {
      failures.add("failed");
    }
    const pullRequests: FeatureOpenPullRequest[] = [];
    let oldest: number | undefined;
    let truncated = page.truncated;
    for (const row of page.entries) {
      if (!approved.has(repositoryKey(row))) {
        failures.add("failed");
        continue;
      }
      const entry = row.projectId === admitted.projectId ? toOpenPullRequest(row) : undefined;
      if (entry === undefined) {
        failures.add("invalid");
        continue;
      }
      if (pullRequests.length === limit) {
        truncated = true;
        break;
      }
      pullRequests.push(entry);
      if (row.observedAt !== undefined) oldest = Math.min(oldest ?? Infinity, row.observedAt);
    }
    const latest = yield* ownFolders(before);
    const after = yield* verifyProject;
    if (
      !sameProjectFolders(before.trackedFolders, after.trackedFolders) ||
      describe(latest) !== describe(own)
    ) {
      return yield* unavailable();
    }
    return {
      pullRequests,
      truncated,
      failures: [...failures],
      observedAt: oldest === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(oldest)),
    };
  });
}
