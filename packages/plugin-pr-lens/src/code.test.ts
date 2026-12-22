import { expect, it } from "vite-plus/test";

import {
  codeNeighborhood,
  codeRevision,
  decodeCodeResult,
  findCodeProvider,
  inspectCodeSource,
  readCode,
  readSelectedCode,
  type CodeClient,
  type CodeFeatureContext,
  type CodeNode,
  type CodeResult,
} from "./code.ts";

const commit = "a".repeat(40);
const scope = { environmentId: "environment", projectId: "project", threadId: "thread" };
function context(releaseId = "installed-release"): CodeFeatureContext {
  return {
    scope,
    operations: [
      {
        pluginId: "tracedecay/workspace",
        releaseId,
        hostApiVersion: "1",
        localId: "code-query",
        version: "1",
        scope: "thread",
        access: "read",
        read: async () => ({ ok: true, value: result() }),
      },
    ],
  };
}

function provider(releaseId?: string) {
  const found = findCodeProvider(context(releaseId));
  if (found.status !== "available") throw new Error("Expected the installed provider");
  return found.provider;
}

function node(id: string): CodeNode {
  return {
    id,
    name: id,
    qualifiedName: id,
    kind: "function",
    language: "typescript",
    path: `src/${id}.ts`,
    startLine: 1,
    endLine: 2,
    startColumn: 0,
    endColumn: 1,
    signature: null,
    isExported: true,
  };
}

function result(operation: CodeResult["operation"] = "callers"): CodeResult {
  return {
    operation,
    checkoutPath: "/checkout",
    matches: [],
    nodes: [node("a"), node("b"), node("c"), node("d")],
    edges: [
      ["a", "b"],
      ["b", "c"],
      ["d", "b"],
    ].map(([source, target]) => ({
      source: source!,
      target: target!,
      kind: "calls",
      confidence: null,
      resolvedBy: "name_resolved",
      provenance: "tree-sitter",
      evidenceGrade: "static-candidate",
      line: 1,
      column: 0,
      referenceName: null,
      candidateTargets: [],
    })),
    files: ["a", "b", "c", "d"].map((id) => ({ path: `src/${id}.ts` })),
    unresolvedReferences: [],
    selection: { state: "matched", candidates: [node("c")] },
    sourceDigests: [],
    stats: null,
    coverage: {
      state: "partial",
      catalogRevision: "catalog-1",
      relationSemantics: "static-candidates",
      columnEncoding: "utf16-code-units",
      languages: ["typescript"],
      filesListed: 10,
      filesIndexed: 4,
      filesSkipped: 6,
      filesUnsupported: 0,
      filesFailed: 0,
      pendingReferences: 0,
      resultLimitReached: false,
      limitations: ["Only a bounded source sample was indexed."],
    },
    index: {
      state: "partial",
      indexedCommit: commit,
      headCommit: commit,
      generation: 1,
      indexedAt: 1,
      changedFiles: 0,
      changedPaths: [],
    },
  };
}

function client(reply: (input: unknown) => unknown | Promise<unknown>): CodeClient {
  return async (input) => ({ ok: true, value: await reply(input) });
}

it("keeps the real path edges and direction when expanding a two-hop neighborhood", () => {
  const graph = result();
  const first = codeNeighborhood(graph, ["c"], { direction: "incoming", depth: 1 });
  expect(first.nodes.map((value) => value.id)).toEqual(["b", "c"]);
  expect(first.edges.map((edge) => [edge.source, edge.target])).toEqual([["b", "c"]]);
  expect(first.truncated).toBe(true);
  const second = codeNeighborhood(graph, ["c"], { direction: "incoming", depth: 2 });
  expect(second.edges.map((edge) => [edge.source, edge.target])).toEqual([
    ["a", "b"],
    ["b", "c"],
    ["d", "b"],
  ]);
  expect(second.depthById.get("a")).toBe(2);
  expect(second.truncated).toBe(false);
  expect(codeNeighborhood(graph, ["c"], { direction: "outgoing", depth: 2 }).edges).toEqual([]);
  expect(
    codeNeighborhood({ ...graph, edges: [] }, ["c"], { direction: "both", depth: 2 }).edges,
  ).toEqual([]);
});

it("preserves ambiguous candidates and rejects severed edges at the protocol boundary", () => {
  const graph = result();
  const ambiguous = {
    ...graph,
    nodes: [],
    edges: [],
    selection: { state: "ambiguous", candidates: [node("a"), node("b")] },
  };
  expect(decodeCodeResult(ambiguous)?.selection).toEqual(ambiguous.selection);
  expect(
    decodeCodeResult({ ...graph, nodes: graph.nodes.filter((value) => value.id !== "b") }),
  ).toBeUndefined();
  expect(decodeCodeResult({ ...graph, nodes: [...graph.nodes, graph.nodes[0]] })).toBeUndefined();
  expect(
    decodeCodeResult({
      ...graph,
      coverage: { ...graph.coverage, relationSemantics: "proven-runtime" },
    }),
  ).toBeUndefined();
});

it("reads a result from a provider that added fields to version 1", () => {
  const sent = result();
  const added = {
    ...sent,
    providerNote: "new",
    nodes: sent.nodes.map((entry) => ({ ...entry, identity: "sha256:" + "a".repeat(64) })),
  };
  expect(decodeCodeResult(added)).toEqual(sent);
  expect(decodeCodeResult({ ...added, checkoutPath: "" })).toBeUndefined();
});

it("uses the admitted release and refuses unsupported operation contracts", async () => {
  const selected = provider("newly-installed-release");
  const read = await readCode(
    selected,
    { operation: "callers", symbol: { name: "c" } },
    { signal: new AbortController().signal },
  );
  expect(read.status).toBe("ready");
  expect(selected.key).not.toBe(provider().key);
  const installed = context();
  expect(
    findCodeProvider({
      ...installed,
      operations: installed.operations.map((entry) => ({ ...entry, version: "2" })),
    }).status,
  ).toBe("incompatible");
  expect(findCodeProvider(undefined).status).toBe("unavailable");
});

it("refuses generation, checkout, digest and release mixing instead of reusing a previous graph", async () => {
  const signal = new AbortController().signal;
  const selected = provider();
  const graph = {
    ...result(),
    sourceDigests: [{ path: "src/c.ts", digest: "1".repeat(64), verified: true }],
  };
  const baseline = await readCode(
    { ...selected, client: client(() => graph) },
    { operation: "callers", symbol: { name: "c" } },
    { signal },
  );
  if (baseline.status !== "ready") throw new Error("Expected an initial graph");
  const variants: CodeResult[] = [
    { ...graph, index: { ...graph.index, generation: 2 } },
    { ...graph, index: { ...graph.index, headCommit: "b".repeat(40) } },
    { ...graph, checkoutPath: "/different-checkout" },
    { ...graph, sourceDigests: [{ path: "src/c.ts", digest: "2".repeat(64), verified: true }] },
  ];
  for (const value of variants)
    expect(
      (
        await readCode(
          { ...selected, client: client(() => value) },
          { operation: "callers", symbol: { name: "c" } },
          { signal, baseline },
        )
      ).status,
    ).toBe("stale");
  expect(
    (
      await readCode(
        provider("replacement-release"),
        { operation: "callers", symbol: { name: "c" } },
        { signal, baseline },
      )
    ).status,
  ).toBe("stale");
});

it("invalidates stale and unindexed reads and discards a response cancelled in flight", async () => {
  const selected = provider();
  const graph = result("freshness");
  const signal = new AbortController().signal;
  const stale = {
    ...graph,
    index: { ...graph.index, state: "stale" },
    coverage: { ...graph.coverage, state: "stale" },
  };
  expect(
    (
      await readCode(
        { ...selected, client: client(() => stale) },
        { operation: "freshness" },
        { signal },
      )
    ).status,
  ).toBe("stale");
  const unindexed = {
    ...graph,
    index: { ...graph.index, state: "unindexed" },
    coverage: { ...graph.coverage, state: "unavailable" },
  };
  expect(
    (
      await readCode(
        { ...selected, client: client(() => unindexed) },
        { operation: "freshness" },
        { signal },
      )
    ).status,
  ).toBe("unindexed");
  const controller = new AbortController();
  expect(
    (
      await readCode(
        {
          ...selected,
          client: client(() => {
            controller.abort();
            return graph;
          }),
        },
        { operation: "freshness" },
        { signal: controller.signal },
      )
    ).status,
  ).toBe("cancelled");
  expect(
    (
      await readCode(
        { ...selected, client: async () => ({ ok: false, code: "forbidden" }) },
        { operation: "freshness" },
        { signal },
      )
    ).status,
  ).toBe("denied");
  expect(
    await readCode(
      { ...selected, client: async () => ({ ok: false, code: "deadline", message: "Too slow." }) },
      { operation: "freshness" },
      { signal },
    ),
  ).toEqual({ status: "timed-out", message: "Too slow." });
  expect(
    (
      await readCode(
        { ...selected, client: client(() => graph) },
        { operation: "status" },
        { signal },
      )
    ).status,
  ).toBe("invalid");
});

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sourceReview() {
  const text = "export function a() {\n}\n";
  const graph = {
    ...result(),
    sourceDigests: [{ path: "src/a.ts", digest: await digest(text), verified: true }],
  };
  const reader = provider();
  const baseline = { status: "ready", result: graph, providerKey: reader.key } as const;
  const file = { status: "ok" as const, revision: commit, text };
  const controller = new AbortController();
  const lines: Array<number | undefined> = [];
  function inspect(read: CodeClient, source = file) {
    const selection = { provider: { ...reader, client: read }, baseline };
    return inspectCodeSource(selection, node("a"), source, {
      signal: controller.signal,
      reveal: async (position) => {
        lines.push(position?.line);
        return { status: "accepted" };
      },
    });
  }
  return { graph, file, controller, lines, inspect, baseline };
}

it("requires matching source bytes before jumping to an exact PR line even at the same commit", async () => {
  const { graph, file, lines, inspect } = await sourceReview();
  const current = client(() => result("freshness"));
  expect(codeRevision(graph, commit)).toBe("same-commit");
  expect(await inspect(current)).toMatchObject({ position: { side: "right", line: 1 } });
  await inspect(current, { ...file, text: "// an uncommitted edit\n" + file.text });
  expect(lines).toEqual([1, undefined]);
  expect(codeRevision(graph, "b".repeat(40))).toBe("different-commit");
  expect(codeRevision(graph, null)).toBe("unknown");
});

it("withholds the entire reveal when a previously verified selection becomes stale at the same HEAD", async () => {
  const { graph, lines, inspect } = await sourceReview();
  const current = result("freshness");
  expect((await inspect(client(() => current))).status).toBe("ready");
  for (const index of [
    { ...graph.index, state: "stale", changedFiles: 1, changedPaths: ["src/a.ts"] },
    { ...graph.index, generation: graph.index.generation + 1 },
  ]) {
    const checked = await inspect(client(() => ({ ...current, index })));
    expect(checked.status).toBe("stale");
  }
  expect(lines).toEqual([1]);
});

it("does not reveal when the inspector leaves during a freshness read", async () => {
  const { controller, inspect, lines } = await sourceReview();
  let pending: AbortSignal | undefined;
  const checked = await inspect(async (_query, signal) => {
    pending = signal;
    controller.abort();
    return { ok: true, value: result("freshness") };
  });
  expect(pending?.aborted).toBe(true);
  expect(checked.status).toBe("cancelled");
  expect(lines).toEqual([]);
});

it("drops a late line rejection instead of opening the file after cancellation", async () => {
  const { baseline, controller, file } = await sourceReview();
  const reader = { ...provider(), client: client(() => result("freshness")) };
  const lines: Array<number | undefined> = [];
  const checked = await inspectCodeSource({ provider: reader, baseline }, node("a"), file, {
    signal: controller.signal,
    reveal: async (position) => {
      lines.push(position?.line);
      controller.abort();
      return { status: "invalid-line" };
    },
  });
  expect(checked.status).toBe("cancelled");
  expect(lines).toEqual([1]);
});

it("applies review line ranges only to matching workspace bytes, including same-HEAD dirty edits", async () => {
  const path = "src/change.ts";
  const reviewed = "export function changed() { return 2; }\n";
  const dirty = "export function unrelated() {}\n" + reviewed;
  const reviewedDigest = await digest(reviewed);
  const dirtyDigest = await digest(dirty);
  const changed = { ...node("changed"), path, endLine: 1 };
  const unrelated = { ...node("unrelated"), path, endLine: 1 };

  async function read(initiallyDirty: boolean, changesDuringAffected = false) {
    const initial: CodeResult = {
      ...result("symbols"),
      nodes: initiallyDirty ? [unrelated, { ...changed, startLine: 2, endLine: 2 }] : [changed],
      edges: [],
      files: [{ path }],
      selection: { state: "not-required", candidates: [] },
      sourceDigests: [
        { path, digest: initiallyDirty ? dirtyDigest : reviewedDigest, verified: true },
      ],
    };
    expect(codeRevision(initial, commit)).toBe("same-commit");
    let current = initial;
    const requests: string[] = [];
    const transport = client((input) => {
      if (!input || typeof input !== "object" || !("operation" in input))
        throw new Error("Expected a code query");
      requests.push(String(input.operation));
      if (input.operation === "affected") {
        expect(input).toEqual({
          operation: "affected",
          filePath: path,
          lineRanges: [{ start: 1, end: 1 }],
          limit: 100,
        });
        current = {
          ...initial,
          operation: "affected",
          nodes: changesDuringAffected ? [unrelated] : [changed],
          index: { ...initial.index, generation: 2 },
          sourceDigests: [
            { path, digest: changesDuringAffected ? dirtyDigest : reviewedDigest, verified: true },
          ],
        };
        return current;
      }
      return input.operation === "freshness"
        ? { ...current, operation: "freshness", nodes: [], files: [], sourceDigests: [] }
        : current;
    });
    const selected = await readSelectedCode(
      { ...provider(), client: transport },
      { operation: "symbols", filePath: path, limit: 100 },
      {
        signal: new AbortController().signal,
        review: {
          revision: commit,
          lineRanges: [{ start: 1, end: 1 }],
          readFile: async () => ({ status: "ok", revision: commit, text: reviewed }),
        },
      },
    );
    return { selected, requests };
  }

  const shifted = await read(true);
  expect(shifted.requests).toEqual(["symbols", "freshness"]);
  expect(shifted.selected.status).toBe("ready");
  if (shifted.selected.status !== "ready") throw new Error("Expected the file-symbol fallback");
  expect(shifted.selected.result.operation).toBe("symbols");
  expect(shifted.selected.result.nodes.map((value) => value.name)).toEqual([
    "unrelated",
    "changed",
  ]);

  const matched = await read(false);
  expect(matched.requests).toEqual(["symbols", "affected", "freshness"]);
  expect(matched.selected.status).toBe("ready");
  if (matched.selected.status !== "ready") throw new Error("Expected verified changed symbols");
  expect(matched.selected.result.operation).toBe("affected");
  expect(matched.selected.result.index.generation).toBe(2);
  expect(matched.selected.result.nodes.map((value) => value.name)).toEqual(["changed"]);

  const changedDuringRead = await read(false, true);
  expect(changedDuringRead.requests).toEqual(["symbols", "affected"]);
  expect(changedDuringRead.selected.status).toBe("stale");
});

it("uses the project checkout without a linked thread and accepts its compiler evidence", async () => {
  const graph = result("symbols");
  const project = findCodeProvider(
    undefined,
    client((query) => ({
      ...graph,
      operation:
        query && typeof query === "object" && "operation" in query ? query.operation : null,
      edges: graph.edges.map((edge) => ({ ...edge, evidenceGrade: "compiler-indexed" })),
      coverage: { ...graph.coverage, state: "complete" },
      index: { ...graph.index, state: "ready", refresh: "building" },
    })),
  );
  if (project.status !== "available") throw new Error("Expected project code");
  const read = await readSelectedCode(
    project.provider,
    { operation: "symbols", filePath: "src/a.ts" },
    { signal: new AbortController().signal },
  );
  expect(read.status).toBe("ready");
});
