import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  PullRequestUnavailableError,
  SourceControlProviderKind,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import type { ProjectRow } from "../orchestration-v2/ProjectStore.ts";
import { readOpenPullRequests } from "./FeatureOpenPullRequests.ts";

const now = "2026-12-18T00:00:00.000Z";
const projectId = ProjectId.make("project:pull-requests");
const github = SourceControlProviderKind.make("github");
const sha = "0123456789abcdef0123456789abcdef01234567";
const project: ProjectRow = {
  projectId,
  title: "Pull requests",
  hasCustomTitle: false,
  workspaceRoot: "/worktrees/pull-requests",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [{ path: "/worktrees/api", name: "api" }],
  pinnedAt: null,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const entry = (number: number, fields?: Partial<PullRequestListEntry>): PullRequestListEntry => ({
  provider: github,
  host: "github.example",
  projectId,
  projectTitle: project.title,
  repository: "owner/repo",
  number,
  title: "Synthetic pull request",
  url: `https://github.example/owner/repo/pull/${number}`,
  author: { login: "octocat", name: "Private Name", avatarUrl: null },
  headBranch: `feature/${number}`,
  headSha: sha,
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 0,
  deletions: 0,
  createdAt: now,
  updatedAt: now,
  observedAt: Date.parse(now) + number,
  viewerReviewRequested: false,
  labels: [],
  ...fields,
});

const provider = (host: string, configured: boolean) => ({
  host,
  kind: github,
  searchesOnHost: true,
  projectCount: 1,
  configured,
  detail: configured ? null : "private diagnostics",
});

const page = (
  entries: ReadonlyArray<PullRequestListEntry>,
  fields?: Partial<PullRequestListResult>,
): PullRequestListResult => ({
  viewers: { "github.example": "private-viewer" },
  providers: [provider("github.example", true)],
  entries,
  errors: [],
  truncated: false,
  nextCursors: {},
  ...fields,
});

const read = (result: PullRequestListResult, unreadable = false) =>
  readOpenPullRequests(
    project,
    { get: () => Effect.succeedSome(project) },
    { list: () => Effect.succeed(result) },
    () => Effect.succeed(unreadable),
    Effect.succeed(true),
  );

describe("readOpenPullRequests", () => {
  it.effect("describes each open pull request and nothing private about the viewer", () =>
    Effect.gen(function* () {
      const result = yield* readOpenPullRequests(
        project,
        { get: () => Effect.succeedSome(project) },
        {
          list: (input) =>
            Effect.gen(function* () {
              // The same key the host's own project list uses, so both share one read.
              expect(input).toEqual({ projectId, state: "open" });
              expect(yield* SourceControlRateLimit.Interactive).toBe(false);
              return page([entry(2, { isDraft: true }), entry(1, { author: null })]);
            }),
        },
        () => Effect.succeed(false),
        Effect.succeed(true),
      ).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));
      expect(result).toEqual({
        pullRequests: [
          {
            provider: github,
            host: "github.example",
            repository: "owner/repo",
            number: 2,
            title: "Synthetic pull request",
            state: "open",
            isDraft: true,
            author: "octocat",
            headBranch: "feature/2",
            baseBranch: "main",
            headSha: sha,
            url: "https://github.example/owner/repo/pull/2",
            updatedAt: now,
          },
          expect.objectContaining({ number: 1, author: null }),
        ],
        truncated: false,
        failures: [],
        observedAt: "2026-12-18T00:00:00.001Z",
      });
      expect(JSON.stringify(result)).not.toMatch(/private/iu);
    }),
  );

  it.effect("states truncation, partial failure and rows it withheld", () =>
    Effect.gen(function* () {
      const many = yield* read(page(Array.from({ length: 101 }, (_, index) => entry(index + 1))));
      expect(many.pullRequests).toHaveLength(100);
      expect(many).toMatchObject({ truncated: true, failures: [] });
      expect(yield* read(page([entry(1)], { truncated: true }))).toMatchObject({ truncated: true });

      const error = { projectId, projectTitle: project.title, message: "token ghp_secret" };
      const limited = yield* read(
        page([entry(1)], { errors: [{ ...error, reason: "rate-limited" }, error] }),
      );
      expect(limited.failures).toEqual(["rate-limited", "failed"]);
      expect(JSON.stringify(limited)).not.toContain("ghp_secret");
      expect(
        yield* read(
          page([entry(1)], {
            providers: [provider("github.example", true), provider("forge.example", false)],
          }),
        ),
      ).toMatchObject({ failures: ["unsupported"] });

      // The host's list has no entry at all for a repository it could not identify.
      expect((yield* read(page([entry(1)]), true)).failures).toEqual(["failed"]);
      expect(yield* Effect.flip(read(page([]), true))).toMatchObject({ reason: "unavailable" });

      const withheld = yield* read(
        page([
          entry(1, { projectId: ProjectId.make("project:other") }),
          entry(2, { state: "merged" }),
          entry(3, { url: "https://user:ghp_secret@github.example/owner/repo/pull/3" }),
          entry(4, { url: "javascript:alert(1)" }),
          entry(5, { headSha: "0123456789ab" }),
        ]),
      );
      expect(withheld.pullRequests).toMatchObject([{ number: 5, headSha: null }]);
      expect(withheld.failures).toEqual(["invalid"]);
    }),
  );

  it.effect("tells an empty list from one that could not be read", () =>
    Effect.gen(function* () {
      expect(yield* read(page([]))).toEqual({
        pullRequests: [],
        truncated: false,
        failures: [],
        observedAt: null,
      });
      const error = { projectId, projectTitle: project.title, message: "ghp_secret" };
      const unavailable = [
        read(page([], { errors: [error] })),
        read(page([], { providers: [] })),
        readOpenPullRequests(
          project,
          { get: () => Effect.succeedSome(project) },
          {
            list: () =>
              Effect.fail(
                new PullRequestUnavailableError({
                  reason: "cli-unauthenticated",
                  requirement: "ghp_secret",
                }),
              ),
          },
          () => Effect.succeed(false),
          Effect.succeed(true),
        ),
      ];
      for (const attempt of unavailable) {
        const failure = yield* Effect.flip(attempt);
        expect(failure).toMatchObject({ _tag: "FeatureServiceError", reason: "unavailable" });
        expect(JSON.stringify(failure)).not.toContain("ghp_secret");
      }
    }),
  );

  it.effect("gives up on a code host after 30 seconds", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const attempt = yield* readOpenPullRequests(
        project,
        { get: () => Effect.succeedSome(project) },
        { list: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)) },
        () => Effect.succeed(false),
        Effect.succeed(true),
      ).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(attempt)).toMatchObject({ reason: "unavailable" });
    }),
  );

  it.effect("withholds the list when access or the project changes during the read", () =>
    Effect.gen(function* () {
      const changes: ReadonlyArray<{ readonly row?: Partial<ProjectRow>; readonly revoke?: true }> =
        [
          { revoke: true },
          { row: { archivedAt: now } },
          { row: { deletedAt: now } },
          { row: { createdAt: "2026-12-18T00:01:00.000Z" } },
          { row: { workspaceRoot: "/elsewhere" } },
          { row: { trackedFolders: [] } },
        ];
      for (const change of changes) {
        let current = true;
        let row = project;
        let calls = 0;
        const attempt = readOpenPullRequests(
          project,
          { get: () => Effect.sync(() => Option.some(row)) },
          {
            list: () =>
              Effect.sync(() => {
                calls += 1;
                if (change.revoke) current = false;
                row = { ...row, ...change.row };
                return page([entry(1)]);
              }),
          },
          () => Effect.succeed(false),
          Effect.sync(() => current),
        );
        expect(yield* Effect.flip(attempt)).toMatchObject({ reason: "unavailable" });
        if (change.revoke) {
          expect(yield* Effect.flip(attempt)).toMatchObject({ reason: "unavailable" });
          expect(calls).toBe(1);
        }
      }
    }),
  );
});
