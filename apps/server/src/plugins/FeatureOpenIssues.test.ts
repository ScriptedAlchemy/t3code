import { describe, expect, it } from "effect-rstest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  IssueUnavailableError,
  type IssueListEntry,
  type IssueListResult,
} from "@t3tools/contracts/issue";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type { ProjectRow, ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { readOpenIssues } from "./FeatureOpenIssues.ts";

const now = "2026-12-18T00:00:00.000Z";
const tracker = IssueTrackerKind.make("github");
const projectId = ProjectId.make("project:issues");
const otherProjectId = ProjectId.make("project:other");
const project: ProjectRow = {
  projectId,
  title: "Issues",
  hasCustomTitle: false,
  workspaceRoot: "/worktrees/issues",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
};

const projects: Pick<ProjectStoreV2["Service"], "get"> = {
  get: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
};

function issue(key: string, fields?: Partial<IssueListEntry>): IssueListEntry {
  return {
    tracker,
    projectId,
    projectTitle: project.title,
    host: "github.example",
    scope: "owner/repo",
    key,
    displayKey: `#${key}`,
    title: "Synthetic issue",
    url: "https://github.example/owner/repo/issues/1",
    author: null,
    state: { category: "open", name: "Open" },
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 19,
    ...fields,
  };
}

function page(entries: ReadonlyArray<IssueListEntry>): IssueListResult {
  return {
    viewers: { "github.example": "private-viewer" },
    trackers: [
      {
        tracker,
        host: "github.example",
        projectCount: 1,
        capabilities: null,
        configured: true,
        detail: null,
      },
    ],
    entries,
    errors: [],
    nextCursors: {},
  };
}

const foldersOf = (key: string | undefined) => ({
  folders: new Map(
    key === undefined ? [] : [[project.workspaceRoot, { key, gitDirectory: `/git/${key}` }]],
  ),
  complete: key !== undefined,
});
const allReadable = { readableFolders: () => Effect.succeed(foldersOf("checkout")) };

describe("readOpenIssues", () => {
  it.effect("reads issues for the checkout that was proven, while it stays that one", () =>
    Effect.gen(function* () {
      const read = (...looks: ReadonlyArray<string | undefined>) => {
        const left = [...looks];
        const asked: Array<unknown> = [];
        return readOpenIssues(
          project,
          projects,
          {
            list: (_input, checkout) =>
              Effect.sync(() => {
                asked.push(checkout && checkout.gitDirectory);
                return page([issue("1")]);
              }),
          },
          { readableFolders: () => Effect.sync(() => foldersOf(left.shift())) },
          Effect.succeed(true),
        ).pipe(
          Effect.map(({ issues, partial }) => ({ asked, count: issues.length, partial })),
          Effect.catch(({ reason }) => Effect.succeed({ asked, reason })),
        );
      };
      expect(yield* read("mine", "mine")).toEqual({
        asked: ["/git/mine"],
        count: 1,
        partial: false,
      });
      expect(yield* read("mine", "theirs")).toEqual({
        asked: ["/git/mine"],
        reason: "unavailable",
      });
      expect(yield* read("mine", undefined)).toMatchObject({ reason: "unavailable" });
      // Only a tracker connected in Settings can answer then, so the Git host's issues are missing.
      expect(yield* read(undefined)).toEqual({ asked: [null], count: 1, partial: true });
    }),
  );

  it.effect("projects a bounded, deduplicated page for the admitted project", () =>
    Effect.gen(function* () {
      const result = yield* readOpenIssues(
        project,
        projects,
        {
          list: (input) => {
            expect(input).toEqual({ projectId, state: "open", sort: "updated", limit: 24 });
            return Effect.succeed(
              page([
                issue("foreign", { projectId: otherProjectId }),
                issue("closed", { state: { category: "closed", name: "Closed" } }),
                issue("oversized-address", { scope: "s".repeat(257) }),
                issue("1", {
                  title: "t".repeat(241),
                  state: { category: "open", name: "o".repeat(65) },
                }),
                issue("1", { host: "GITHUB.EXAMPLE", scope: "OWNER/REPO" }),
                ...Array.from({ length: 25 }, (_, index) => issue(String(index + 2))),
              ]),
            );
          },
        },
        allReadable,
        Effect.succeed(true),
      );

      expect(result).toEqual({
        observedAt: expect.any(String),
        partial: true,
        issues: [
          {
            tracker,
            host: "github.example",
            scope: "owner/repo",
            key: "1",
            displayKey: "#1",
            title: "t".repeat(240),
            stateName: "o".repeat(64),
          },
          ...Array.from({ length: 23 }, (_, index) => ({
            tracker,
            host: "github.example",
            scope: "owner/repo",
            key: String(index + 2),
            displayKey: `#${index + 2}`,
            title: "Synthetic issue",
            stateName: "Open",
          })),
        ],
      });
    }),
  );

  it.effect("distinguishes a complete empty result from incomplete coverage and failed reads", () =>
    Effect.gen(function* () {
      const read = (result: IssueListResult) =>
        readOpenIssues(
          project,
          projects,
          { list: () => Effect.succeed(result) },
          allReadable,
          Effect.succeed(true),
        );
      const empty = page([]);
      expect(yield* read(empty)).toMatchObject({ issues: [], partial: false });
      expect(
        yield* read({ ...empty, nextCursors: { "github.example owner/repo": "cursor-secret" } }),
      ).toEqual({ issues: [], partial: true, observedAt: expect.any(String) });
      const errors = [{ projectId, projectTitle: project.title, message: "tracker diagnostics" }];
      expect(yield* read({ ...page([issue("1")]), errors })).toMatchObject({ partial: true });
      for (const result of [
        { ...empty, trackers: [] },
        { ...empty, errors },
      ]) {
        expect(yield* read(result).pipe(Effect.flip)).toEqual(
          expect.objectContaining({ _tag: "FeatureServiceError", reason: "unavailable" }),
        );
      }
      const failed = readOpenIssues(
        project,
        projects,
        { list: () => Effect.fail(new IssueUnavailableError({ reason: "unauthenticated" })) },
        allReadable,
        Effect.succeed(true),
      );
      expect(yield* failed.pipe(Effect.flip)).toMatchObject({
        _tag: "FeatureServiceError",
        reason: "unavailable",
      });
    }),
  );

  it.effect("withholds a pending result after revocation and refuses a retained capability", () =>
    Effect.gen(function* () {
      let current = true;
      let calls = 0;
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const read = readOpenIssues(
        project,
        projects,
        {
          list: () =>
            Effect.gen(function* () {
              calls += 1;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(resume);
              return page([issue("1")]);
            }),
        },
        allReadable,
        Effect.sync(() => current),
      );
      const pending = yield* Effect.forkChild(read);
      yield* Deferred.await(started);
      current = false;
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(pending).pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(yield* read.pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(calls).toBe(1);
    }),
  );

  it.effect("rejects a project replaced at the same path while listing", () =>
    Effect.gen(function* () {
      let row = project;
      const read = readOpenIssues(
        project,
        { get: () => Effect.sync(() => Option.some(row)) },
        {
          list: () =>
            Effect.sync(() => {
              row = { ...project, createdAt: "2026-12-18T00:01:00.000Z" };
              return page([issue("1")]);
            }),
        },
        allReadable,
        Effect.succeed(true),
      );
      expect(yield* read.pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
    }),
  );
});
