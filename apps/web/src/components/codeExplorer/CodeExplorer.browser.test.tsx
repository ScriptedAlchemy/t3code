import { page } from "@rstest/browser";
import "../../index.css";
import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectCodeCoverage,
  ProjectCodeEdge,
  ProjectCodeIndexInfo,
  ProjectCodeQuery,
  ProjectCodeQueryInput,
  ProjectCodeQueryResult,
  ProjectCodeSymbol,
} from "@t3tools/contracts/projectCode";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";
import { render } from "../../../test/render";

const state = rs.hoisted(() => ({
  respond: (_query: unknown): unknown => undefined,
  freshness: null as unknown,
  atoms: new Map<string, unknown>(),
  queries: [] as unknown[],
  capabilities: {} as Record<string, boolean>,
  freshnessRequests: 0,
  canQuery: null as unknown,
}));
rs.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        configValueAtom: () => Atom.make({ environment: { capabilities: state.capabilities } }),
      },
    }) as never,
);
rs.mock(
  import("../../state/projectCode"),
  () =>
    ({
      projectCode: {
        query: Object.assign(
          (target: { input: ProjectCodeQueryInput }) => {
            state.queries.push(target.input.query);
            const key = JSON.stringify(target.input.query);
            let atom = state.atoms.get(key);
            if (atom === undefined) {
              const value = state.respond(target.input.query);
              atom = Atom.make(
                value === undefined ? AsyncResult.initial(true) : AsyncResult.success(value),
              );
              state.atoms.set(key, atom);
            }
            return atom;
          },
          { permissionAtom: () => state.canQuery },
        ),
        freshness: Object.assign(
          () => {
            state.freshnessRequests += 1;
            return Atom.make(
              state.freshness === null
                ? AsyncResult.initial(true)
                : AsyncResult.success(state.freshness),
            );
          },
          { permissionAtom: () => state.canQuery },
        ),
      },
    }) as never,
);

import { selectActiveRightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { CodeExplorerDialogHost } from "./CodeExplorerDialogHost";
import { codeExplorerRequestAtom } from "./openCodeExplorer";
import { within as within2 } from "@testing-library/dom";

const environmentId = EnvironmentId.make("explorer-browser");
const projectId = ProjectId.make("project");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

const coverage = (
  coverageState: ProjectCodeCoverage["state"],
  resultLimitReached = false,
): ProjectCodeCoverage => ({
  state: coverageState,
  catalogRevision: "test",
  relationSemantics: "static-candidates",
  columnEncoding: "utf16-code-units",
  languages: ["typescript"],
  filesListed: 10,
  filesIndexed: 10,
  filesSkipped: 0,
  filesUnsupported: 0,
  filesFailed: 0,
  pendingReferences: 0,
  resultLimitReached,
  limitations: ["Relations are static candidates."],
});
const index = (indexState: ProjectCodeIndexInfo["state"]): ProjectCodeIndexInfo => ({
  state: indexState,
  indexedCommit: "abcdef1234",
  headCommit: "abcdef1234",
  generation: 3,
  indexedAt: 1,
  changedFiles: indexState === "stale" ? 2 : 0,
  changedPaths: [],
});
const symbol = (name: string, path: string, startLine: number): ProjectCodeSymbol => ({
  id: name,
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
const edge = (
  source: string,
  target: string,
  evidenceGrade: ProjectCodeEdge["evidenceGrade"],
  line: number | null = null,
): ProjectCodeEdge => ({
  source,
  target,
  kind: "calls",
  confidence: null,
  resolvedBy: null,
  provenance: null,
  evidenceGrade,
  line,
  column: null,
  referenceName: null,
  candidateTargets: [],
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

const greet = symbol("greet", "src/defs.ts", 4);
const caller = symbol("caller", "src/use.ts", 10);
const main = symbol("main", "src/main.ts", 1);
const format = symbol("format", "src/fmt.ts", 2);
const helpers = Array.from({ length: 40 }, (_, i) => symbol(`helper${i}`, `src/h${i}.ts`, 1));

const relation = (
  operation: "callers" | "callees",
  focus: ProjectCodeSymbol,
  nodes: ReadonlyArray<ProjectCodeSymbol>,
  edges: ReadonlyArray<ProjectCodeEdge>,
  coverageState: ProjectCodeCoverage["state"] = "complete",
) =>
  result(operation, {
    nodes: [focus, ...nodes],
    edges: [...edges],
    selection: { state: "matched", candidates: [focus] },
    coverage: coverage(coverageState),
  });

function respond(
  query: ProjectCodeQuery,
  coverageState: ProjectCodeCoverage["state"],
): ProjectCodeQueryResult | undefined {
  if (query.operation === "search") {
    return result("search", { matches: [{ symbol: main, score: 1, highlights: [] }] });
  }
  if (query.operation === "path") {
    const found = query.from.name === "main";
    return result("path", {
      nodes: found ? [main, caller, greet] : [],
      edges: found
        ? [
            edge("main", "caller", "static-candidate", 2),
            edge("caller", "greet", "compiler-indexed", 12),
          ]
        : [],
      selection: { state: "matched", candidates: [] },
      pathSearch: {
        found,
        maxDepth: 6,
        visitedSymbols: found ? 3 : 42,
        walkTruncated: false,
        unresolvedEndpoint: null,
      },
    });
  }
  if (query.operation !== "callers" && query.operation !== "callees") return undefined;
  const far = query.depth === 2;
  const name = query.symbol.name;
  if (name === "greet" && query.operation === "callers") {
    return relation(
      "callers",
      greet,
      far ? [caller, main] : [caller],
      [
        edge("caller", "greet", "static-candidate", 12),
        ...(far ? [edge("main", "caller", "heuristic-candidate", 3)] : []),
      ],
      coverageState,
    );
  }
  if (name === "greet") {
    return relation(
      "callees",
      greet,
      far ? [format, ...helpers] : [format],
      [
        edge("greet", "format", "compiler-indexed", 5),
        ...(far ? helpers.map((helper) => edge("format", helper.id, "static-candidate")) : []),
      ],
      coverageState,
    );
  }
  if (name === "caller" && query.operation === "callers") {
    return relation("callers", caller, [main], [edge("main", "caller", "static-candidate", 3)]);
  }
  if (name === "caller") {
    return relation("callees", caller, [greet], [edge("caller", "greet", "static-candidate", 12)]);
  }
  return undefined;
}

function setup(options?: {
  readonly coverage?: ProjectCodeCoverage["state"];
  readonly index?: ProjectCodeIndexInfo["state"];
  readonly empty?: boolean;
}) {
  state.capabilities = { projectCode: true, projectCodePath: true, projectCodeFreshness: true };
  state.freshnessRequests = 0;
  state.atoms.clear();
  state.queries.length = 0;
  state.respond = (query) => {
    const typed = query as ProjectCodeQuery;
    if (!options?.empty) return respond(typed, options?.coverage ?? "complete");
    // An unavailable index matches the symbol but has nothing around it.
    return typed.operation === "callers" || typed.operation === "callees"
      ? relation(typed.operation, greet, [], [], options.coverage)
      : undefined;
  };
  state.freshness = result("freshness", { index: index(options?.index ?? "ready") });
  useRightPanelStore.setState({ byThreadKey: {} });
  state.canQuery = Atom.make(true);
  const registry = AtomRegistry.make();
  registry.set(codeExplorerRequestAtom, {
    environmentId,
    projectId,
    threadRef,
    serverThreadId: threadRef.threadId,
    symbol: greet,
    key: 1,
  });
  return registry;
}

const renderHost = (registry: AtomRegistry.AtomRegistry) =>
  render(
    <RegistryContext.Provider value={registry}>
      <CodeExplorerDialogHost environmentId={environmentId} projectId={projectId} />
    </RegistryContext.Provider>,
  );

const graph = (name: string) => page.getByRole("group", { name: `Call graph around ${name}` });
const left = (element: Element) => element.getBoundingClientRect().left;

it("centers the symbol with callers left and callees right, and lists the same symbols", async () => {
  const registry = setup();
  await using _screen = await renderHost(registry);
  const callGraph = graph("greet");
  await expect.element(callGraph).toBeVisible();

  expect(
    left(
      within2(
        within2(document.body).getByRole("group", {
          name: "Call graph around greet",
        }),
      ).getByRole("button", { name: /Re-center on caller, caller 1 hop/ }),
    ),
  ).toBeLessThan(
    left(
      within2(
        within2(document.body).getByRole("group", {
          name: "Call graph around greet",
        }),
      ).getByRole("button", { name: /Open greet at src\/defs\.ts:4/ }),
    ),
  );
  expect(
    left(
      within2(
        within2(document.body).getByRole("group", {
          name: "Call graph around greet",
        }),
      ).getByRole("button", { name: /Open greet at src\/defs\.ts:4/ }),
    ),
  ).toBeLessThan(
    left(
      within2(
        within2(document.body).getByRole("group", {
          name: "Call graph around greet",
        }),
      ).getByRole("button", { name: /Re-center on format, callee 1 hop/ }),
    ),
  );

  // Each connector carries its evidence grade.
  const grades = [
    ...within2(document.body)
      .getByRole("group", { name: "Call graph around greet" })
      .querySelectorAll("path[data-grade]"),
  ].map((path) => path.getAttribute("data-grade"));
  expect(grades.toSorted()).toEqual(["compiler-indexed", "static-candidate"]);

  // The text list is the same neighbourhood, with grades and call-site lines spelled out.
  const callers = page.getByRole("region", { name: "Callers" });
  await expect
    .element(
      callers.getByRole("button", { name: /caller.*src\/use\.ts:12.*1 hop · static candidate/ }),
    )
    .toBeVisible();
  const callees = page.getByRole("region", { name: "Callees" });
  await expect
    .element(callees.getByRole("button", { name: /format.*src\/fmt\.ts:2.*compiler indexed/ }))
    .toBeVisible();
  await expect.element(page.getByText("Ready")).toBeVisible();
});

it("expands to two hops and stops drawing at the cap, saying what it left out", async () => {
  const registry = setup();
  await using _screen = await renderHost(registry);
  await expect.element(graph("greet")).toBeVisible();
  expect(within2(document.body).queryByText(/More were found than the explorer draws/)).toBeNull();

  await page.getByRole("button", { name: "2 hops" }).click();
  await expect
    .element(graph("greet").getByRole("button", { name: /Re-center on main, caller 2 hops/ }))
    .toBeVisible();
  await expect
    .element(
      page.getByText(
        "Showing 32 symbols. More were found than the explorer draws (60 at most, 30 per side).",
      ),
    )
    .toBeVisible();
  expect(
    within2(within2(document.body).getByRole("region", { name: "Callees" })).queryAllByRole(
      "listitem",
    ),
  ).toHaveLength(30);
  expect(state.queries).toContainEqual(
    expect.objectContaining({ operation: "callees", depth: 2, limit: 30 }),
  );
});

it("re-centers on a clicked node, goes back, and opens a symbol at its line", async () => {
  const registry = setup();
  await using _screen = await renderHost(registry);
  await graph("greet")
    .getByRole("button", { name: /Re-center on caller/ })
    .click();
  await expect.element(graph("caller")).toBeVisible();
  await expect
    .element(graph("caller").getByRole("button", { name: /Re-center on main, caller 1 hop/ }))
    .toBeVisible();

  await page.getByRole("button", { name: "Back" }).click();
  await expect.element(graph("greet")).toBeVisible();

  // A caller opens at its call site and the explorer gets out of the way.
  await page.getByRole("button", { name: "Open caller at src/use.ts:12" }).click();
  await expect.element(graph("greet")).not.toBeAttached();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({ relativePath: "src/use.ts", revealLine: 12 });
});

it("answers a path query and states the bound of a miss", async () => {
  const registry = setup();
  await using _screen = await renderHost(registry);
  await expect.element(graph("greet")).toBeVisible();

  await page.getByRole("button", { name: "…reaches greet" }).click();
  await page.getByRole("searchbox", { name: "Path target symbol" }).fill("main");
  await page.getByRole("button", { name: "Find" }).click();
  await page.getByRole("list", { name: "Path target candidates" }).getByRole("button").click();
  const route = page.getByRole("list", { name: "Call path from main to greet" });
  await expect.element(route).toBeVisible();
  expect(
    within2(
      within2(document.body).getByRole("list", {
        name: "Call path from main to greet",
      }),
    )
      .queryAllByRole("button")
      .map((row) => row.textContent),
  ).toEqual([
    "mainsrc/main.ts:1start",
    "callersrc/use.ts:10hop 1 · calls · static candidate",
    "greetsrc/defs.ts:4hop 2 · calls · compiler indexed",
  ]);

  await page.getByRole("button", { name: "greet reaches…" }).click();
  await page.getByRole("button", { name: "Find" }).click();
  await page.getByRole("list", { name: "Path target candidates" }).getByRole("button").click();
  await expect
    .element(
      page.getByText(
        /No call path from greet to main within 6 hops \(42 symbols walked\)\. That does not prove there is none\./,
      ),
    )
    .toBeVisible();
});

it("warns when the index is stale", async () => {
  const registry = setup({ coverage: "stale", index: "stale" });
  await using _screen = await renderHost(registry);
  await expect.element(graph("greet")).toBeVisible();
  await expect.element(page.getByText(/The index is stale for some of these files/)).toBeVisible();
  await expect.element(page.getByText("Stale", { exact: true })).toBeVisible();
});

it("says the index is not ready instead of drawing an empty graph", async () => {
  const registry = setup({ empty: true, coverage: "unavailable", index: "unindexed" });
  await using _screen = await renderHost(registry);
  await expect
    .element(
      page.getByText(
        "The code index is not ready for this checkout, so no calls can be shown yet.",
      ),
    )
    .toBeVisible();
  await expect.element(page.getByText(/No static callers or callees found/)).toBeVisible();
  expect(
    within2(document.body).queryByRole("group", {
      name: "Call graph around greet",
    }),
  ).toBeNull();
  await expect.element(page.getByText("Not indexed")).toBeVisible();
});

it("clears code while file access is revoked, even when a reply arrives late", async () => {
  const registry = setup();
  const answer = state.respond;
  // The second hop stays pending until after access is gone.
  state.respond = (query) =>
    (query as { depth?: number }).depth === 2 ? undefined : answer(query);
  const canQuery = state.canQuery as Atom.Writable<boolean>;
  const request = registry.get(codeExplorerRequestAtom)!;
  await using _screen = await renderHost(registry);
  await expect.element(graph("greet")).toBeVisible();
  await page.getByRole("button", { name: "2 hops" }).click();
  await expect.element(page.getByText("Reading the second hop…")).toBeVisible();

  registry.set(canQuery, false);
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  const sent = state.queries.length;
  for (const [key, atom] of state.atoms) {
    registry.set(
      atom as Atom.Writable<AsyncResult.AsyncResult<unknown>>,
      AsyncResult.success(answer(JSON.parse(key))),
    );
  }
  expect(within2(document.body).queryByText("greet")).toBeNull();
  expect(state.queries).toHaveLength(sent);

  // Regained access waits for the user to open the explorer again.
  registry.set(canQuery, true);
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  registry.set(codeExplorerRequestAtom, { ...request, key: 2 });
  await expect.element(graph("greet")).toBeVisible();
});

it("keeps the legacy explorer usable without sending unsupported path or freshness queries", async () => {
  const registry = setup();
  state.capabilities = { projectCode: true };
  await using _screen = await renderHost(registry);
  await expect.element(graph("greet")).toBeVisible();
  await expect.element(page.getByText("Update the server to use call paths.")).toBeVisible();
  expect(
    within2(document.body).queryByRole("searchbox", {
      name: "Path target symbol",
    }),
  ).toBeNull();
  expect(state.queries).not.toContainEqual(expect.objectContaining({ operation: "path" }));
  expect(state.queries).not.toContainEqual(expect.objectContaining({ operation: "search" }));
  expect(state.freshnessRequests).toBe(0);
});
