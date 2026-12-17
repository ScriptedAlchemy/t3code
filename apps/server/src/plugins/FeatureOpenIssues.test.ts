import { expect, it } from "@effect/vitest";
import { ProjectId, type IssueListResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { readOpenIssues } from "./FeatureOpenIssues.ts";
import type { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";

const id = ProjectId.make("orchard");
function fixture() {
  let live = true;
  let root = "/orchard";
  let calls = 0;
  let after = () => {};
  const projects = {
    get: () =>
      Effect.sync(() => Option.some({ workspaceRoot: root, archivedAt: null, deletedAt: null })),
  } as unknown as Pick<ProjectStoreV2["Service"], "get">;
  const row = {
    projectId: id,
    tracker: "github",
    host: "github.com",
    scope: "fruit/pear",
    key: "1",
    displayKey: "#1",
    title: "Orchard paths",
    url: "private",
    state: { category: "open", name: "Open" },
    author: { login: "private" },
  };
  const entries = [
    row,
    { ...row, scope: "FRUIT/pear" },
    { ...row, key: "2", projectId: "other" },
    { ...row, key: "3", state: { category: "closed" } },
  ];
  const page = { entries, trackers: [{ configured: true }], nextCursors: {}, errors: [] };
  const read = readOpenIssues(
    id,
    projects,
    {
      list: (input) =>
        Effect.sync(() => {
          calls++;
          expect(input).toEqual({ projectId: id, state: "open", sort: "updated", limit: 24 });
          after();
          return page as unknown as IssueListResult;
        }),
    },
    () => live,
  );
  return {
    read,
    page,
    row,
    calls: () => calls,
    disable: () => {
      live = false;
    },
    move: () => {
      root = "/other";
    },
    during: (fn: () => void) => {
      after = fn;
    },
  };
}

it.effect("keeps one public summary for each open issue in the bound project", () =>
  Effect.gen(function* () {
    const f = fixture();
    expect(f.calls()).toBe(0);
    const result = yield* f.read;
    expect(result.issues).toEqual([
      {
        tracker: "github",
        host: "github.com",
        scope: "fruit/pear",
        key: "1",
        displayKey: "#1",
        title: "Orchard paths",
        stateName: "Open",
      },
    ]);
    expect(result.partial).toBe(true);
    f.page.entries.splice(
      0,
      4,
      ...Array.from({ length: 28 }, (_, i) => ({ ...f.row, key: String(i) })),
    );
    const many = yield* f.read;
    expect(many.issues).toHaveLength(24);
    expect(many.partial).toBe(true);
    f.page.entries.length = 0;
    expect((yield* f.read).partial).toBe(false);
    f.page.trackers.length = 0;
    expect((yield* Effect.flip(f.read)).reason).toBe("unavailable");
  }),
);
it.effect("rechecks project and operation lifetime across provider I/O", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.disable();
    expect((yield* Effect.flip(f.read)).reason).toBe("unavailable");
    expect(f.calls()).toBe(0);
    for (const change of ["move", "disable"] as const) {
      const g = fixture();
      g.during(g[change]);
      expect((yield* Effect.flip(g.read)).reason).toBe("unavailable");
      expect(g.calls()).toBe(1);
    }
  }),
);
