import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import type { FeatureOperationDeclaration } from "@t3tools/contracts/plugins";
import {
  CodeLineageEvidence,
  LinkedWorkReadEvidence,
  ThreadReadEvidence,
  ThreadSearchEvidence,
} from "@t3tools/plugin-api/feature-evidence";
import type {
  FeatureToolDeclaration,
  InstalledFeatureRelease,
} from "@t3tools/plugin-api/feature-release";
import { featureToolName } from "@t3tools/shared/agentTools";
import type { T3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import type { FeatureRuntime } from "./FeatureRuntime.ts";
import * as IntelligencePlugins from "./IntelligencePlugins.ts";

type AgentTools = NonNullable<PluginCatalogEntry["agentTools"]>;

/** Describe only native routes the host actually calls. A plugin cannot nominate an arbitrary tool. */
function nativeReads(operations: ReadonlyArray<FeatureOperationDeclaration>, selected: boolean) {
  const reads: Array<{ name: T3McpToolId; title: string; operation: string }> = [];
  const add = (operation: FeatureOperationDeclaration, name: T3McpToolId, title: string) => {
    if (
      operations.some(
        ({ localId, version, access, scope }) =>
          localId === operation.localId &&
          version === operation.version &&
          access === operation.access &&
          scope === operation.scope,
      )
    )
      reads.push({ name, title, operation: operation.localId });
  };
  if (selected && operations.some(IntelligencePlugins.isCodeQuery)) {
    add(IntelligencePlugins.codeQuery, "t3_project_code_query", "Query the code graph");
    add(CodeLineageEvidence, "t3_project_file_history", "Trace symbol lineage in file history");
  }
  add(ThreadSearchEvidence, "t3_thread_search", "Find related messages");
  add(ThreadReadEvidence, "t3_thread_read", "Read cited turn summaries");
  add(LinkedWorkReadEvidence, "pull_request_read", "Find edits linked to a pull request");
  add(LinkedWorkReadEvidence, "read_issue", "Find edits linked to an issue");
  return reads;
}

export function usesNativeQuery(
  declaration: FeatureToolDeclaration,
  operation: Pick<FeatureOperationDeclaration, "scope" | "version">,
) {
  return (
    declaration.access === "read" &&
    IntelligencePlugins.isCodeQuery({
      localId: declaration.operationId,
      access: declaration.access,
      scope: operation.scope,
      version: operation.version,
    })
  );
}

/** Settings reflect the installed release and saved selection, including pending restarts. */
export function declaredAgentTools(
  release: InstalledFeatureRelease,
  selected: boolean,
): AgentTools {
  if (!("operations" in release)) return [];
  const native = nativeReads(release.operations, selected);
  const tools = (release.tools ?? []).flatMap((tool) => {
    if (
      selected &&
      release.operations.some(
        (op) =>
          tool.access === "read" && tool.operationId === op.localId && usesNativeQuery(tool, op),
      )
    )
      return [];
    return [
      {
        name: featureToolName(release.pluginId, tool.localId),
        title: tool.title,
        access: tool.access,
      },
    ];
  });
  return [
    ...tools,
    ...native.map(({ name, title }) => ({
      name,
      title,
      access: "read" as const,
      native: true as const,
    })),
  ];
}

/** Recompute from live bindings on each search. Only registered, visible server tools can match. */
export function featureSearchTerms(
  runtime: Pick<FeatureRuntime["Service"], "catalog" | "tools">,
  codePlugin: string | undefined,
) {
  const terms = new Map<string, string[]>();
  for (const { name, pluginId, declaration, isCurrent, scope, version } of runtime.tools) {
    if (!isCurrent()) continue;
    const target =
      codePlugin === pluginId && usesNativeQuery(declaration, { scope, version })
        ? "t3_project_code_query"
        : name;
    const { localId, title, searchTerms } = declaration;
    terms.set(target, [
      ...(terms.get(target) ?? []),
      pluginId,
      localId,
      pluginId + "." + localId,
      title,
      ...(searchTerms ?? []),
    ]);
  }
  for (const { available, generation, pluginId, operations } of runtime.catalog) {
    if (!available || !generation) continue;
    for (const { name, title, operation } of nativeReads(operations, pluginId === codePlugin)) {
      terms.set(name, [...(terms.get(name) ?? []), pluginId, operation, title]);
    }
  }
  return terms;
}
