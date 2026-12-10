import { render } from "@coldtea/pr-lens-renderer";
import {
  LENSES,
  safeParseGraphDoc,
  type Delta,
  type FileRef,
  type GraphDoc,
  type Lens,
} from "@coldtea/pr-lens-schema";

import type { PullRequestCodePosition } from "@t3tools/plugin-api/ui";

export type ReviewGraph = {
  readonly doc: GraphDoc;
  readonly lenses: readonly Lens[];
};

export function decodeReviewGraph(
  text: string,
):
  | { readonly status: "ready"; readonly graph: ReviewGraph }
  | { readonly status: "invalid" | "unsupported" | "empty" } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { status: "invalid" };
  }
  const parsed = safeParseGraphDoc(data);
  if (!parsed.ok) {
    return {
      status: parsed.error.code === "UNSUPPORTED_SCHEMA_VERSION" ? "unsupported" : "invalid",
    };
  }
  const doc = parsed.value;
  const lenses = LENSES.filter((lens) => {
    if (!doc.lenses.includes(lens)) return false;
    if (lens === "data-flow") return doc.flows.length > 0;
    if (lens === "data-model") return doc.dataModel !== undefined;
    return true;
  });
  return lenses.length === 0 ? { status: "empty" } : { status: "ready", graph: { doc, lenses } };
}

export function renderDiagram(doc: GraphDoc, lens: Lens) {
  const staticDoc = {
    ...doc,
    edges: doc.edges.map((edge) => ({ ...edge, animated: false })),
    flows: doc.flows.map((flow) => ({
      ...flow,
      messages: flow.messages.map((message) => ({ ...message, animated: false })),
    })),
  };
  const { svg, width, height } = render(staticDoc, { lens, theme: "neutral" });
  return {
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.toWellFormed())}`,
    width,
    height,
  };
}

interface Source {
  readonly label: string;
  readonly delta: Delta;
  readonly files: readonly FileRef[];
}

export interface Anchor {
  readonly label: string;
  readonly path: string;
  readonly position?: PullRequestCodePosition;
}

export function sourceAnchors(doc: GraphDoc, lens: Lens): readonly Anchor[] {
  const sources: readonly Source[] =
    lens === "architecture"
      ? [...doc.nodes, ...doc.edges.map((edge) => ({ ...edge, label: edge.label ?? edge.id }))]
      : lens === "data-flow"
        ? doc.flows.flatMap((flow) => flow.messages)
        : (doc.dataModel?.tables ?? []);
  const anchors = new Map<string, Anchor>();
  for (const source of sources) {
    for (const file of source.files) {
      const side =
        (file.revision ?? (source.delta === "removed" ? "base" : "head")) === "base"
          ? "left"
          : "right";
      const key = JSON.stringify([file.path, side, file.startLine]);
      if (anchors.has(key)) continue;
      const fileAnchor = { label: source.label, path: file.path };
      anchors.set(
        key,
        file.startLine === undefined
          ? fileAnchor
          : { ...fileAnchor, position: { side, line: file.startLine } },
      );
    }
  }
  return [...anchors.values()];
}

export function graphProvenance(
  doc: GraphDoc,
  reviewUrl: string,
  revision: string | null,
): "matched" | "stale" | "different-review" {
  const { repo, head, pullRequest } = doc.provenance;
  try {
    const review = new URL(reviewUrl);
    const pathname = decodeURIComponent(review.pathname).replace(/\/$/, "");
    const repoPath = `/${repo.owner}/${repo.name}`;
    if (
      review.host.toLowerCase() !== repo.host.toLowerCase() ||
      !pathname.toLowerCase().startsWith(`${repoPath.toLowerCase()}/`)
    ) {
      return "different-review";
    }
    if (pullRequest?.url) {
      const declared = new URL(pullRequest.url);
      if (
        declared.origin !== review.origin ||
        decodeURIComponent(declared.pathname).replace(/\/$/, "") !== pathname
      ) {
        return "different-review";
      }
    } else if (
      pullRequest &&
      !["pull", "-/merge_requests", "pull-requests", "pullrequest"].some(
        (segment) => pathname.slice(repoPath.length) === `/${segment}/${pullRequest.number}`,
      )
    ) {
      return "different-review";
    }
  } catch {
    return "different-review";
  }
  return head.sha.length === 40 && head.sha === revision?.toLowerCase() ? "matched" : "stale";
}
