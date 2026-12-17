// oxlint-disable effecttsgo/node-builtin-import -- The test reads its fixture from disk.
import * as NodeFSP from "node:fs/promises";

import { expect, it } from "vite-plus/test";

import { decodeReviewGraph, graphProvenance, renderDiagram, sourceAnchors } from "./graph.ts";

const fixture = await NodeFSP.readFile(
  new URL("../examples/review.graph.json", import.meta.url),
  "utf8",
);
const reviewUrl = "https://github.com/example/billing/pull/42";

function fixtureGraph() {
  const result = decodeReviewGraph(fixture);
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error("unreachable");
  return result.graph;
}

it("draws the available lenses using the upstream GraphDoc renderer", () => {
  const { doc, lenses } = fixtureGraph();
  expect(lenses).toEqual(["architecture", "data-flow", "data-model"]);
  const labels = ["Invoice handler", "Delivery requested", "Delivery attempts"];
  for (const [index, lens] of lenses.entries()) {
    const { height, width, src } = renderDiagram(doc, lens);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const svg = decodeURIComponent(src.slice(src.indexOf(",") + 1));
    const label = labels[index];
    expect(label).toBeDefined();
    expect(svg).toContain(label);
    expect(svg).not.toContain("<animateMotion");
  }
});

it("refuses invalid graph references and distinguishes unsupported versions", () => {
  const invalid = fixture.replace('"to": "delivery-worker"', '"to": "unknown-worker"');
  expect(decodeReviewGraph(invalid).status).toBe("invalid");
  expect(decodeReviewGraph(fixture.replace('"0.3.1"', '"9.0.0"')).status).toBe("unsupported");
  expect(decodeReviewGraph("{").status).toBe("invalid");
});

it("uses the public file references and keeps line jumps bound to graph provenance", () => {
  const { doc } = fixtureGraph();
  expect(sourceAnchors(doc, "architecture").map(({ path, position }) => [path, position])).toEqual([
    ["src/invoice.ts", { side: "right", line: 12 }],
    ["src/worker.ts", { side: "right", line: 3 }],
    ["src/legacy-mailer.ts", { side: "left", line: 7 }],
  ]);
  expect(sourceAnchors(doc, "data-flow")[0]?.path).toBe("src/invoice.ts");
  expect(sourceAnchors(doc, "data-model")[0]?.path).toBe("db/0042_delivery_attempts.sql");
  expect(graphProvenance(doc, reviewUrl, doc.provenance.head.sha)).toBe("matched");
  expect(graphProvenance(doc, reviewUrl, doc.provenance.base.sha)).toBe("stale");
  expect(graphProvenance(doc, reviewUrl.replace("42", "43"), doc.provenance.head.sha)).toBe(
    "different-review",
  );
});
