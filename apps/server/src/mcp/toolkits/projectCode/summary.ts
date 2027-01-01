import type * as Tool from "effect/ai/Tool";
import type { ProjectCodeToolkit } from "./tools.ts";

type Answer = Tool.Success<typeof ProjectCodeToolkit.tools.t3_project_code_query>;
type Graph = Extract<Answer, { coverage: unknown }>;

const flat = (value: string) =>
  JSON.stringify(value)
    .slice(1, -1)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

// Keep the result structured between servers. A provider that prefers structuredContent
// over text should receive the same short answer as one that only reads text.
export function presentCode(
  result: Answer,
  format: "json" | "text" | undefined,
  thread: boolean,
): Answer {
  if (
    !("coverage" in result) ||
    format === "json" ||
    (!thread && format !== "text") ||
    result.operation === "status" ||
    result.operation === "freshness" ||
    result.operation === "dead-code"
  )
    return result;
  return { summary: summarize(result) };
}

function summarize(result: Graph) {
  const {
    operation,
    coverage: c,
    index,
    selection,
    edges,
    unresolvedReferences,
    pathSearch,
  } = result;
  const lines = [
    [
      operation,
      result.checkoutSource,
      result.threadBranch && flat(result.threadBranch),
      "static candidates",
      selection.state === "not-required" ? "" : "selection " + selection.state,
    ]
      .filter(Boolean)
      .join(" · "),
    `${c.state} · ${c.filesIndexed}/${c.filesListed} files indexed, ${c.filesSkipped} skipped, ${c.filesUnsupported} unsupported, ${c.filesFailed} failed, ${c.pendingReferences} pending references` +
      (c.resultLimitReached ? " · result limit reached" : ""),
  ];
  if (index) {
    lines.push(
      `Index ${index.state} g${index.generation} at ${index.indexedCommit ?? "unknown"}, ${index.changedFiles} changed` +
        (index.headCommit !== index.indexedCommit
          ? `, HEAD ${index.headCommit ?? "unknown"}`
          : "") +
        (index.changedPaths.length ? " " + index.changedPaths.map(flat).join(", ") : ""),
    );
  } else lines.push("Index freshness unknown");
  if (result.revisionMismatch) lines.push("Revision mismatch");
  for (const source of result.sourceDigests)
    if (!source.verified) lines.push("Unverified " + flat(source.path));
  lines.push(...c.limitations.map(flat));

  const ids = new Map<string, number>();
  const paths = new Set<string>();
  const selected = new Set(selection.candidates.map((node) => node.id));
  const ref = (id: string) => (ids.has(id) ? "#" + ids.get(id) : "(unlisted)");
  const outline = operation === "search" || operation === "symbols";
  for (const node of [
    ...selection.candidates,
    ...result.matches.map((match) => match.symbol),
    ...result.nodes,
  ]) {
    if (ids.has(node.id)) continue;
    ids.set(node.id, ids.size + 1);
    paths.add(node.path);
    const signature = outline && node.signature ? node.signature.replace(/\s+/g, " ").trim() : "";
    lines.push(
      `${ref(node.id)}${selected.has(node.id) ? "*" : ""} ${flat(node.path)}:${node.startLine}-${node.endLine} ${flat(node.kind)} ${flat(node.name)}` +
        (node.isExported ? " exported" : "") +
        (signature
          ? " | " + flat(signature.slice(0, 200)) + (signature.length > 200 ? "…" : "")
          : ""),
    );
  }
  if (!ids.size && (outline || !result.files.length)) lines.push("No match in the indexed files");
  for (const file of result.files) if (!paths.has(file.path)) lines.push(flat(file.path));
  for (const edge of edges) {
    const evidence = [edge.evidenceGrade, edge.resolvedBy, edge.provenance]
      .filter(Boolean)
      .join("/");
    lines.push(
      `${ref(edge.source)}${edge.line ? ":" + edge.line : ""} ${flat(edge.kind)} ${ref(edge.target)} (${flat(evidence)})` +
        (edge.referenceName ? " via " + flat(edge.referenceName) : "") +
        (edge.candidateTargets.length ? " or " + edge.candidateTargets.map(ref).join(", ") : ""),
    );
  }
  for (const group of result.symbolGroups ?? []) {
    lines.push(
      `${ref(group.symbol)} callers ${group.callers.map(ref).join(",") || "none found"}, tests ${group.tests.map(ref).join(",") || "none found"}`,
    );
  }
  if (pathSearch)
    lines.push(
      `Path ${pathSearch.found ? "found" : "not found"} within depth ${pathSearch.maxDepth}, ${pathSearch.visitedSymbols} visited` +
        (pathSearch.walkTruncated ? ", traversal truncated" : "") +
        (pathSearch.unresolvedEndpoint ? ", unresolved " + pathSearch.unresolvedEndpoint : ""),
    );
  const groups = Map.groupBy(unresolvedReferences, (site) => site.from);
  for (const [id, sites] of groups) {
    const owner = ids.has(id) ? ref(id) : flat(sites[0]!.filePath);
    lines.push(
      `Unresolved in ${owner} (${sites.length}) ` +
        sites
          .map(
            (site) =>
              `${site.line} ${flat(site.kind)} ${flat(site.name)}` +
              (site.candidates.length ? " →? " + site.candidates.map(ref).join(",") : ""),
          )
          .join(", "),
    );
  }
  lines.push('Use format "json" for full graph details. * marks selection candidates.');
  return lines.join("\n");
}
