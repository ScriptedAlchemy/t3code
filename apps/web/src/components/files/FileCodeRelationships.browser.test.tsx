import "../../index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectFileHistoryResult,
  ProjectCodeCoverage,
  ProjectCodeQueryInput,
  ProjectCodeQueryResult,
  ProjectCodeSymbol,
} from "@t3tools/contracts/projectCode";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { page } from "@rstest/browser";
import { expect, it, rs } from "@rstest/core";
import { render } from "../../../test/render";

const state = rs.hoisted(() => ({
  results: new Map<string, unknown>(),
  queries: [] as Array<{ environmentId: string; input: unknown }>,
  capabilities: { projectCode: true } as Record<string, boolean>,
  canReadThreads: true,
  deniedEnvironment: null as EnvironmentId | null,
}));
rs.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        configValueAtom: (environmentId: EnvironmentId) =>
          Atom.make({
            environment: {
              capabilities:
                environmentId === state.deniedEnvironment
                  ? { projectCode: true, projectCodeFileHistory: false }
                  : { ...state.capabilities },
            },
          }),
      },
    }) as never,
);
rs.mock(
  import("../../state/projectCode"),
  () =>
    ({
      projectCode: {
        query: Object.assign(
          (target: { environmentId: string; input: ProjectCodeQueryInput }) => {
            state.queries.push(target);
            return (
              state.results.get(target.input.query.operation) ??
              Atom.make(AsyncResult.initial(true))
            );
          },
          { permissionAtom: () => Atom.make(true) },
        ),
        freshness: Object.assign(
          (target: { environmentId: string; input: ProjectCodeQueryInput }) => {
            state.queries.push(target);
            return state.results.get("freshness") ?? Atom.make(AsyncResult.initial(true));
          },
          { permissionAtom: () => Atom.make(true) },
        ),
        fileHistory: Object.assign(
          (target: { environmentId: string; input: unknown }) => {
            state.queries.push(target);
            return state.results.get("history") ?? Atom.make(AsyncResult.initial(true));
          },
          {
            permissionAtom: (environmentId: EnvironmentId) =>
              Atom.make(state.canReadThreads && environmentId !== state.deniedEnvironment),
          },
        ),
      },
    }) as never,
);
rs.mock(
  import("../../state/entities"),
  () =>
    ({
      useQuietThreadShell: () => ({ id: "thread", projectId: "project" }),
    }) as never,
);

import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { useCommandPaletteMount, useCommandPaletteStore } from "../../commandPaletteStore";
import { CodeExplorerDialogHost } from "../codeExplorer/CodeExplorerDialogHost";
import { ThreadCodeIndexRow } from "../chat/ThreadCodeIndexRow";
import { FileCodeRelationships } from "./FileCodeRelationships";
import { within } from "@testing-library/dom";

const threadRef = {
  environmentId: EnvironmentId.make("code-browser"),
  threadId: ThreadId.make("thread"),
};
const coverage = (state: ProjectCodeCoverage["state"]): ProjectCodeCoverage => ({
  state,
  catalogRevision: "test",
  relationSemantics: "static-candidates",
  columnEncoding: "utf16-code-units",
  languages: ["typescript"],
  filesListed: 12,
  filesIndexed: 10,
  filesSkipped: 2,
  filesUnsupported: 0,
  filesFailed: 0,
  pendingReferences: 0,
  resultLimitReached: false,
  limitations: ["Relations are static candidates."],
});
const symbol = (id: string, name: string, path: string, startLine: number): ProjectCodeSymbol => ({
  id,
  name,
  qualifiedName: name,
  kind: "function",
  language: "typescript",
  path,
  startLine,
  endLine: startLine + 2,
  startColumn: 0,
  endColumn: 1,
  signature: null,
  isExported: true,
});
const result = (
  operation: ProjectCodeQueryResult["operation"],
  overrides: Partial<ProjectCodeQueryResult>,
): ProjectCodeQueryResult => ({
  operation,
  checkoutPath: "/repo",
  matches: [],
  nodes: [],
  edges: [],
  files: [],
  unresolvedReferences: [],
  selection: { state: "not-required", candidates: [] },
  sourceDigests: [],
  stats: null,
  coverage: coverage("complete"),
  ...overrides,
});
const greet = symbol("greet", "greet", "src/defs.ts", 4);
const caller = symbol("caller", "caller", "src/use.ts", 10);
const spec = symbol("spec", "greets", "src/defs.test.ts", 3);
const edge = (source: string, line: number | null) => ({
  source,
  target: greet.id,
  kind: "calls",
  confidence: null,
  resolvedBy: "import",
  provenance: null,
  evidenceGrade: "static-candidate" as const,
  line,
  column: null,
  referenceName: null,
  candidateTargets: [],
});

function setup(outline: ProjectCodeQueryResult) {
  state.queries.length = 0;
  state.capabilities = {
    projectCode: true,
    projectCodeFreshness: true,
    projectCodeTests: true,
    projectCodeFileHistory: true,
    projectCodePath: true,
    projectCodeAffected: true,
  };
  state.canReadThreads = true;
  state.deniedEnvironment = null;
  state.results.clear();
  state.results.set("symbols", Atom.make(AsyncResult.success(outline)));
  state.results.set(
    "callers",
    Atom.make(
      AsyncResult.success(
        result("callers", {
          nodes: [greet, caller],
          edges: [edge(caller.id, 12)],
          selection: { state: "matched", candidates: [greet] },
        }),
      ),
    ),
  );
  state.results.set(
    "impact",
    Atom.make(
      AsyncResult.success(
        result("impact", {
          nodes: [greet, caller, spec],
          edges: [edge(caller.id, 12), edge(spec.id, 5)],
          selection: { state: "matched", candidates: [greet] },
        }),
      ),
    ),
  );
  useRightPanelStore.setState({ byThreadKey: {} });
  return AtomRegistry.make();
}

const activeSurface = () =>
  selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef);

it("queries only on demand, labels stale static evidence, and opens results at their line", async () => {
  const registry = setup(result("symbols", { nodes: [greet], coverage: coverage("stale") }));
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <FileCodeRelationships
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        relativePath="src/defs.ts"
      />
    </RegistryContext.Provider>,
  );
  const header = screen.getByRole("button", { name: "Code relationships" });
  await expect.element(header).toBeVisible();
  expect(state.queries).toEqual([]);

  await header.click();
  await expect.element(screen.getByText(/Stale · some returned files changed/)).toBeVisible();
  expect(
    state.queries.find(
      ({ input }) => (input as ProjectCodeQueryInput).query?.operation === "symbols",
    ),
  ).toEqual({
    environmentId: threadRef.environmentId,
    input: {
      projectId: ProjectId.make("project"),
      threadId: threadRef.threadId,
      query: { operation: "symbols", filePath: "src/defs.ts", limit: 50 },
    },
  });

  await screen.getByRole("button", { name: /^greet/ }).click();
  expect(activeSurface()).toMatchObject({ relativePath: "src/defs.ts", revealLine: 4 });

  // A caller opens at the call site, not the caller's declaration.
  await screen.getByRole("button", { name: /src\/use\.ts:12/ }).click();
  expect(activeSurface()).toMatchObject({ relativePath: "src/use.ts", revealLine: 12 });

  await screen.getByRole("button", { name: "Impact" }).click();
  const rows = screen.getByRole("button", { name: /symbol · static candidate/ });
  // Likely affected tests sort first.
  await expect.element(rows.nth(1)).toBeVisible();
  expect(
    within(screen.container)
      .queryAllByRole("button", { name: /symbol · static candidate/ })
      .map((row) => row.textContent),
  ).toEqual([
    "testsrc/defs.test.ts1 symbol · static candidate",
    "filesrc/use.ts1 symbol · static candidate",
  ]);
  await rows.first().click();
  expect(activeSurface()).toMatchObject({ relativePath: "src/defs.test.ts", revealLine: 3 });
});

it("says when a file has no indexed declarations instead of implying it has none", async () => {
  const registry = setup(result("symbols", { coverage: coverage("partial") }));
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <FileCodeRelationships
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        relativePath="README.weird"
      />
    </RegistryContext.Provider>,
  );
  await screen.getByRole("button", { name: "Code relationships" }).click();
  await expect.element(screen.getByText(/partial coverage, 10 of 12 files indexed/)).toBeVisible();
  await expect.element(screen.getByText(/language may be unsupported/)).toBeVisible();
});

const renderSection = (registry: AtomRegistry.AtomRegistry, relativePath = "src/defs.ts") =>
  render(
    <RegistryContext.Provider value={registry}>
      <FileCodeRelationships
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        relativePath={relativePath}
      />
    </RegistryContext.Provider>,
  );

it("reads only freshness until a file search opens the thread's call graph", async () => {
  const registry = setup(result("symbols", { nodes: [greet] }));
  state.results.set(
    "callees",
    Atom.make(
      AsyncResult.success(
        result("callees", { nodes: [greet], selection: { state: "matched", candidates: [greet] } }),
      ),
    ),
  );
  state.results.set(
    "freshness",
    Atom.make(
      AsyncResult.success(
        result("freshness", {
          coverage: coverage("partial"),
          stats: { files: 10, nodes: 94, edges: 132, lastUpdated: 1 },
          index: {
            state: "partial",
            generation: 7,
            headCommit: null,
            indexedCommit: null,
            indexedAt: 1,
            changedFiles: 0,
            changedPaths: [],
          },
        }),
      ),
    ),
  );
  function IndexWithPalette() {
    useCommandPaletteMount();
    return (
      <>
        <ThreadCodeIndexRow {...threadRef} projectId={ProjectId.make("project")} />
        <CodeExplorerDialogHost
          environmentId={threadRef.environmentId}
          projectId={ProjectId.make("project")}
        />
      </>
    );
  }
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <IndexWithPalette />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Partial")).toBeVisible();
  await screen.getByText("Code index").click();
  await expect.element(page.getByText("94")).toBeVisible();
  await expect.element(page.getByText("132")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Refresh" })).toBeVisible();
  expect(state.queries.length).toBeGreaterThan(0);
  for (const request of state.queries)
    expect(request.input).toEqual({
      projectId: "project",
      threadId: "thread",
      query: { operation: "freshness" },
    });
  await page.getByText("File path").click();
  await page.getByRole("textbox", { name: "File path" }).fill("src/defs.ts");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: /greet.*src\/defs.ts/ }).click();
  await expect.element(page.getByRole("group", { name: "Call graph around greet" })).toBeVisible();
  expect(state.queries).toContainEqual({
    environmentId: threadRef.environmentId,
    input: {
      projectId: "project",
      threadId: "thread",
      query: { operation: "symbols", filePath: "src/defs.ts", limit: 20 },
    },
  });
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect.element(page.getByRole("textbox", { name: "File path" })).toHaveValue("src/defs.ts");
  await page.getByRole("button", { name: /greet.*src\/defs.ts/ }).click();
  await page.getByRole("button", { name: "Open source", exact: true }).click();
  expect(activeSurface()).toMatchObject({ relativePath: "src/defs.ts", revealLine: 4 });
  await screen.getByRole("button", { name: /^Code index/ }).click();
  await page.getByRole("button", { name: "Search Conversations and Symbols" }).click();
  expect(useCommandPaletteStore.getState()).toMatchObject({ open: true, mode: "project" });
});

it("lists prior work as present at checkpoint and opens the thread", async () => {
  const registry = setup(result("symbols", { nodes: [greet] }));
  const history: ProjectFileHistoryResult = {
    path: "src/defs.ts",
    relation: "present-at-checkpoint",
    lineage: {
      threadId: threadRef.threadId,
      pluginId: "example/code",
      revision: "core:2:1",
      coverage: "complete",
      checkout: "verified",
      sourceDigest: "f".repeat(64),
      truncated: false,
      gaps: [],
      edits: [
        {
          itemId: TurnItemId.make("change"),
          runId: null,
          action: "update",
          matchedSymbols: ["currentSymbol"],
        },
      ],
    },
    entries: [
      {
        threadId: ThreadId.make("history-thread"),
        title: "Refactor greetings",
        archived: true,
        checkpoints: 2,
        lastCheckpointAt: "2026-10-01T00:00:00.000Z",
        lastKind: "modified",
        additions: 4,
        deletions: 1,
      },
    ],
    limitReached: false,
    index: { state: "catching-up", pendingCheckpoints: 30 },
  };
  state.results.set("history", Atom.make(AsyncResult.success(history)));
  state.capabilities = { projectCode: false, projectCodeFileHistory: true };
  state.deniedEnvironment = EnvironmentId.make("no-thread-read");
  const section = (environmentId: EnvironmentId) => (
    <RegistryContext.Provider value={registry}>
      <FileCodeRelationships
        environmentId={environmentId}
        threadRef={{ ...threadRef, environmentId }}
        relativePath="src/defs.ts"
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(section(threadRef.environmentId));
  await screen.getByRole("button", { name: "Code relationships" }).click();

  await expect
    .element(screen.getByText(/the file changed in that thread's workspace/))
    .toBeVisible();
  await expect.element(screen.getByText("currentSymbol")).toBeVisible();
  await expect.element(screen.getByText("30 older checkpoints are not indexed yet.")).toBeVisible();
  const row = screen.getByRole("button", { name: /Refactor greetings/ });
  await expect.element(row).toBeVisible();
  expect(
    within(screen.container).getByRole("button", { name: /Refactor greetings/ }).textContent,
  ).toContain("present at 2 checkpoints");
  expect(
    within(screen.container).getByRole("button", { name: /Refactor greetings/ }).textContent,
  ).toContain("archived");
  expect(screen.container.textContent).not.toMatch(/authored/i);
  await row.click();
  await rs.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/code-browser/history-thread"),
  );
  await screen.rerender(section(EnvironmentId.make("no-thread-read")));
  await expect.element(row).not.toBeAttached();
  expect(state.queries.filter(({ input }) => "path" in (input as object))).toMatchObject([
    {
      environmentId: threadRef.environmentId,
      input: { path: "src/defs.ts", threadId: threadRef.threadId },
    },
  ]);
});

it("offers only the views this connection and server can answer", async () => {
  const registry = setup(result("symbols", { nodes: [greet] }));
  state.capabilities = { projectCode: true };
  state.canReadThreads = false;
  await using screen = await renderSection(registry);
  await screen.getByRole("button", { name: "Code relationships" }).click();
  await expect.element(screen.getByRole("button", { name: /^greet/ })).toBeVisible();
  expect(within(screen.container).queryAllByRole("button", { name: "Prior work" })).toHaveLength(0);
});

it("shows a static index badge and tests reaching the selected symbol", async () => {
  const registry = setup(result("symbols", { nodes: [greet] }));
  state.results.set(
    "freshness",
    Atom.make(
      AsyncResult.success(
        result("freshness", {
          index: {
            state: "stale",
            indexedCommit: "abcdef0123456789",
            headCommit: "1234567890abcdef",
            generation: 4,
            indexedAt: 0,
            changedFiles: 3,
            changedPaths: [],
          },
        }),
      ),
    ),
  );
  state.results.set(
    "tests",
    Atom.make(
      AsyncResult.success(
        result("tests", {
          nodes: [greet, caller, spec],
          edges: [edge(caller.id, 12), { ...edge(spec.id, 5), target: caller.id }],
          selection: { state: "matched", candidates: [greet] },
          symbolGroups: [{ symbol: greet.id, callers: [], tests: [spec.id] }],
        }),
      ),
    ),
  );
  await using screen = await renderSection(registry);
  const header = screen.getByRole("button", { name: /Code relationships/ });
  await header.click();
  await expect.element(screen.getByText("Stale @abcdef0")).toBeVisible();
  await screen.getByRole("button", { name: /^greet/ }).click();
  await screen.getByRole("button", { name: "Tests", exact: true }).click();
  const row = screen.getByRole("button", { name: /src\/defs\.test\.ts:3/ });
  await expect.element(row).toBeVisible();
  expect(
    within(screen.container).getByRole("button", { name: /src\/defs\.test\.ts:3/ }).textContent,
  ).toContain("2 hops · static");
  await row.click();
  expect(activeSurface()).toMatchObject({ relativePath: "src/defs.test.ts", revealLine: 3 });
});

it("does not request unsupported freshness, tests or prior work and explains the server update", async () => {
  const registry = setup(result("symbols", { nodes: [greet] }));
  state.capabilities = { projectCode: true };
  await using screen = await renderSection(registry);
  await screen.getByRole("button", { name: "Code relationships" }).click();
  await screen.getByRole("button", { name: /^greet/ }).click();
  await screen.getByRole("button", { name: "Tests", exact: true }).click();
  await expect.element(screen.getByText("Update the server to use tests.")).toBeVisible();
  await screen.getByRole("button", { name: "Prior work", exact: true }).click();
  await expect.element(screen.getByText("Update the server to use prior work.")).toBeVisible();
  expect(
    state.queries.every(({ input }) =>
      ["symbols", "callers"].includes((input as ProjectCodeQueryInput).query?.operation),
    ),
  ).toBe(true);
});
