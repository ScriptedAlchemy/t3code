import type { PullRequestCodeViewProps } from "@t3tools/plugin-api/ui";
import { FeatureClientProvider, type FeatureClient } from "@t3tools/plugin-api/feature-client";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import selection from "../../../packages/plugin-pr-lens/examples/selection.json";
import graph from "../../../packages/plugin-pr-lens/examples/review.graph.json";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { createTestFederationHost } from "./federationHost";
import { act, render } from "./render";

it("opens a head line and a base file directly from an independently built diagram", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: installed.dispose };
  const view = installed.registry.getSnapshot().pullRequestCodeViews[0];
  if (!view) throw new Error("PR Lens did not register its review layout");
  const revealLocation = vi.fn(async () => ({ status: "accepted" as const }));
  const revision = graph.provenance.head.sha;
  await using screen = await render(
    <view.Component
      url={graph.provenance.pullRequest.url}
      environmentId="review"
      headOid={revision}
      commitOid={null}
      headChecks={null}
      locale="en"
      files={[]}
      hasMoreFiles={false}
      reviewThreadsTruncated={false}
      onRevealFile={() => {}}
      revealLocation={revealLocation}
      readRevisionFile={async () => ({ status: "ok", revision, text: JSON.stringify(graph) })}
    />,
  );
  await expect.element(screen.getByRole("region", { name: "Architecture diagram" })).toBeVisible();
  await screen.getByRole("button", { name: "Expand canvas" }).click();
  const diagram = screen.getByRole("region", { name: "Architecture diagram" });
  await diagram.getByRole("button", { name: /Invoice handler/i }).click();
  expect(revealLocation).toHaveBeenLastCalledWith(
    "src/invoice.ts",
    { side: "right", line: 12 },
    { pathSide: "right" },
  );
  await screen.getByRole("button", { name: "Back to map" }).click();
  const removed = diagram.getByRole("button", { name: /Inline mailer/i });
  (removed.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(revealLocation).toHaveBeenLastCalledWith("src/legacy-mailer.ts", undefined, {
    pathSide: "left",
  });
});

async function openLens(
  graph: typeof import("../../../packages/plugin-pr-lens/examples/review.graph.json"),
  revealLocation: PullRequestCodeViewProps["revealLocation"],
  hostHead = graph.provenance.head.sha,
) {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins(selection);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(installed.dispose);
  const view = installed.registry.getSnapshot().pullRequestCodeViews[0];
  if (!view) throw new Error("PR Lens did not register its review layout");
  const screen = cleanup.use(
    await render(
      <view.Component
        url={graph.provenance.pullRequest.url}
        environmentId="review"
        headOid={hostHead}
        commitOid={null}
        headChecks={null}
        locale="en"
        files={[]}
        hasMoreFiles={false}
        reviewThreadsTruncated={false}
        onRevealFile={() => {}}
        revealLocation={revealLocation}
        readRevisionFile={async () => ({
          status: "ok",
          revision: hostHead,
          text: JSON.stringify(graph),
        })}
      />,
    ),
  );
  await expect.element(screen.getByRole("region", { name: "Architecture diagram" })).toBeVisible();
  await screen.getByRole("button", { name: "Expand canvas" }).click();
  const lifetime = cleanup.move();
  return { ...screen, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
}

it("reports a host that cannot open a diagram location instead of failing silently", async () => {
  const revealLocation = vi.fn(async () => ({ status: "invalid-line" as const }));
  await using screen = await openLens(graph, revealLocation);
  await screen
    .getByRole("region", { name: "Architecture diagram" })
    .getByRole("button", { name: "Delivery worker" })
    .click();
  expect(revealLocation).toHaveBeenLastCalledWith(
    "src/worker.ts",
    { side: "right", line: 3 },
    { pathSide: "right" },
  );
  await expect
    .element(screen.getByRole("status").filter({ hasText: "unavailable in the current diff" }))
    .toBeVisible();
});

it("sends file-only jumps for every side when the graph names another revision", async () => {
  const revealLocation = vi.fn(async () => ({ status: "accepted" as const }));
  const bothSides = {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.delta === "removed"
        ? {
            ...node,
            files: node.files.map((file) => ({ ...file, path: "src/invoice.ts" })),
          }
        : node,
    ),
  };
  await using screen = await openLens(
    bothSides,
    revealLocation,
    "3333333333333333333333333333333333333333",
  );
  const diagram = screen.getByRole("region", { name: "Architecture diagram" });
  await diagram.getByRole("button", { name: "Invoice handler" }).click();
  await userEvent.keyboard("{Escape}{Tab}{Space}");
  expect(revealLocation.mock.calls).toEqual([
    ["src/invoice.ts", undefined, { pathSide: "right" }],
    ["src/worker.ts", undefined, { pathSide: "right" }],
  ]);
  await screen.getByRole("button", { name: "Back to map" }).click();
  await screen.getByText("Source locations").click();
  await expect
    .element(screen.getByRole("button", { name: "Invoice handler src/invoice.ts", exact: true }))
    .toBeInTheDocument();
  await screen
    .getByRole("button", { name: "Inline mailer src/invoice.ts Base", exact: true })
    .click();
  expect(revealLocation).toHaveBeenLastCalledWith("src/invoice.ts", undefined, {
    pathSide: "left",
  });
});

it("anchors the overlay to the renderer's atlas and follows each lens", async () => {
  const revealLocation = vi.fn(async () => ({ status: "accepted" as const }));
  await using screen = await openLens(graph, revealLocation);
  const diagram = screen.getByRole("region", { name: "Architecture diagram" });
  const image = (await diagram.getByRole("img").element()).getBoundingClientRect();
  const worker = (
    await diagram.getByRole("button", { name: "Delivery worker" }).element()
  ).getBoundingClientRect();
  // The atlas places the worker card at x 456..828 of 860 and y 196..248 of 388.
  expect((worker.left - image.left) / image.width).toBeCloseTo(456 / 860, 2);
  expect((worker.top - image.top) / image.height).toBeCloseTo(196 / 388, 2);
  expect(worker.width / image.width).toBeCloseTo(372 / 860, 2);
  expect(worker.height / image.height).toBeCloseTo(52 / 388, 2);

  await screen.getByRole("button", { name: "Data flow" }).click();
  const flow = screen.getByRole("region", { name: "Data flow diagram" });
  await flow.getByRole("button", { name: "Delivery requested" }).click();
  expect(revealLocation).toHaveBeenLastCalledWith(
    "src/invoice.ts",
    { side: "right", line: 12 },
    { pathSide: "right" },
  );
  await expect
    .element(flow.getByRole("button", { name: "Invoice handler" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Back to map" }).click();
  await screen.getByRole("button", { name: "Data model" }).click();
  await screen
    .getByRole("region", { name: "Data model diagram" })
    .getByRole("button", { name: "Delivery attempts" })
    .click();
  expect(revealLocation).toHaveBeenLastCalledWith(
    "db/0042_delivery_attempts.sql",
    {
      side: "right",
      line: 4,
    },
    { pathSide: "right" },
  );
});

function indexedSymbol(id: string) {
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

function indexedResult(operation: "freshness" | "symbols" | "callers", id = "beta") {
  const symbol = indexedSymbol(id);
  return {
    operation,
    checkoutPath: "/review",
    matches: [],
    nodes: operation === "freshness" ? [] : [symbol],
    edges: [],
    files: [{ path: symbol.path }],
    unresolvedReferences: [],
    selection: { state: "not-required", candidates: [] },
    sourceDigests: [],
    stats: null,
    coverage: {
      state: "partial",
      catalogRevision: "catalog-1",
      relationSemantics: "static-candidates",
      columnEncoding: "utf16-code-units",
      languages: ["typescript"],
      filesListed: 2,
      filesIndexed: 2,
      filesSkipped: 0,
      filesUnsupported: 0,
      filesFailed: 0,
      pendingReferences: 0,
      resultLimitReached: false,
      limitations: [],
    },
    index: {
      state: "partial",
      indexedCommit: graph.provenance.head.sha,
      headCommit: graph.provenance.head.sha,
      generation: 1,
      indexedAt: 1,
      changedFiles: 0,
      changedPaths: [],
    },
  };
}

type IndexedResult = ReturnType<typeof indexedResult>;
type IndexedQuery = {
  readonly operation: Parameters<typeof indexedResult>[0];
  readonly filePath?: string;
};

it("discards obsolete code reads after selection and linked-feature revocation", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: installed.dispose };
  const view = installed.registry.getSnapshot().pullRequestCodeViews[0];
  if (!view) throw new Error("PR Lens did not register its review layout");
  const alphaRead = Promise.withResolvers<IndexedResult>();
  const alphaStarted = Promise.withResolvers<AbortSignal>();
  const callersRead = Promise.withResolvers<IndexedResult>();
  const callersStarted = Promise.withResolvers<AbortSignal>();
  let generation = 0;
  const client: FeatureClient = {
    service: async () => ({ ok: false, code: "unavailable", retryable: false }),
    threadPolicy: {
      availability: () => ({ available: false, code: "unavailable" }),
      read: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
      rebind: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
      recover: async () => ({ ok: false, code: "unavailable", retryable: false, uncertain: false }),
    },
    subscriptionAvailability: () => ({ available: false, code: "unavailable" }),
    watch: async () => ({ ok: false, code: "unavailable", retryable: false }),
    commandAvailability: () => ({ available: false, code: "unavailable" }),
    command: async (_identity, _domain, _command, _input, options) => ({
      ok: false,
      commandId: options.commandId,
      code: "unavailable",
      retryable: false,
      uncertain: false,
    }),
    availability: () => ({ available: true }),
    invoke: async (_identity, operation, input, options) => {
      const query = input as IndexedQuery;
      // TraceDecay builds its first sample on a query and may rebuild it for each new selector.
      if (query.operation !== "freshness") generation += 1;
      const queriedGeneration = generation;
      let result: IndexedResult;
      if (query.operation === "symbols" && query.filePath === "src/alpha.ts") {
        alphaStarted.resolve(options.signal!);
        result = await alphaRead.promise;
      } else if (query.operation === "callers") {
        callersStarted.resolve(options.signal!);
        result = await callersRead.promise;
      } else result = indexedResult(query.operation);
      result = {
        ...result,
        coverage: {
          ...result.coverage,
          state: queriedGeneration === 0 ? "unavailable" : "partial",
        },
        index: {
          ...result.index,
          generation: queriedGeneration,
          state: queriedGeneration === 0 ? "unindexed" : "partial",
        },
      };
      // oxlint-disable-next-line t3code/no-inline-schema-compile -- The emitted remote supplies its operation schema dynamically at this contract boundary.
      return { ok: true, value: Schema.decodeSync(operation.output)(result) };
    },
  };
  const props: PullRequestCodeViewProps = {
    url: graph.provenance.pullRequest.url,
    environmentId: "review",
    headOid: graph.provenance.head.sha,
    commitOid: null,
    headChecks: null,
    locale: "en",
    hasMoreFiles: false,
    reviewThreadsTruncated: false,
    files: ["alpha", "beta"].map((id) => ({
      path: `src/${id}.ts`,
      additions: 1,
      deletions: 0,
      viewed: null,
      unresolvedThreads: 0,
    })),
    onRevealFile: () => {},
    revealLocation: async () => ({ status: "accepted" }),
    readRevisionFile: async () => ({ status: "unavailable" }),
    featureContext: {
      scope: { environmentId: "review", projectId: "project", threadId: "thread" },
      operations: [
        {
          pluginId: "tracedecay/workspace",
          releaseId: "selected-release",
          hostApiVersion: "1",
          localId: "code-query",
          version: "1",
          scope: "thread",
          access: "read",
        },
      ],
    },
  };
  await using screen = await render(
    <FeatureClientProvider client={client}>
      <view.Component {...props} />
    </FeatureClientProvider>,
  );
  const alphaSignal = await alphaStarted.promise;
  await screen
    .getByRole("complementary", { name: "Changed files" })
    .getByRole("button", { name: /beta\.ts/ })
    .click();
  const relationships = screen.getByRole("main", { name: "Code relationships" });
  await expect.element(relationships.getByRole("button", { name: /beta function/ })).toBeVisible();
  expect(alphaSignal.aborted).toBe(true);
  await act(async () => {
    alphaRead.resolve(indexedResult("symbols", "alpha"));
    await alphaRead.promise;
  });
  await expect
    .element(relationships.getByRole("button", { name: /alpha function/ }))
    .not.toBeInTheDocument();
  const replacementStarted = Promise.withResolvers<void>();
  const replacementContinue = Promise.withResolvers<void>();
  const replacement: FeatureClient = {
    ...client,
    invoke: async (identity, operation, input, options) => {
      if ((input as IndexedQuery).operation === "symbols") {
        replacementStarted.resolve();
        await replacementContinue.promise;
      }
      return client.invoke(identity, operation, input, options);
    },
  };
  await screen.rerender(
    <FeatureClientProvider client={replacement}>
      <view.Component {...props} />
    </FeatureClientProvider>,
  );
  await replacementStarted.promise;
  await expect
    .element(relationships.getByRole("button", { name: /beta function/ }))
    .not.toBeInTheDocument();
  await act(async () => {
    replacementContinue.resolve();
    await replacementContinue.promise;
  });
  await expect.element(relationships.getByRole("button", { name: /beta function/ })).toBeVisible();
  await relationships.getByRole("button", { name: /beta function/ }).click();
  const callersSignal = await callersStarted.promise;
  await screen.rerender(
    <FeatureClientProvider client={replacement}>
      <view.Component {...props} featureContext={undefined} />
    </FeatureClientProvider>,
  );
  expect(callersSignal.aborted).toBe(true);
  await act(async () => {
    callersRead.resolve(indexedResult("callers", "revokedConsumer"));
    await callersRead.promise;
  });
  await expect
    .element(screen.getByRole("status").filter({ hasText: "No linked code context" }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /revokedConsumer/ }))
    .not.toBeInTheDocument();
});
