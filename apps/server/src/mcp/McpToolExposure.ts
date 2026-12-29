// oxlint-disable-next-line effecttsgo/node-builtin-import -- Proxy byte checks synchronously fork the same digest for each candidate page length.
import * as NodeCrypto from "node:crypto";
import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

// Listed because output requests name it: an agent with its own `tool_search` only finds listed tools.
const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_TOOLS,
  TOOL_CALL,
  "t3_submit_output",
]);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ToolSearchResult {
  readonly tools: ReadonlyArray<ListedTool>;
  readonly nextCursor?: string;
  readonly restartRequired?: true;
  readonly notice?: string;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly searchTerms?: readonly string[] | undefined;
  readonly isEnabled?: () => boolean;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: {
        readonly mode?: McpToolExposureMode | undefined;
        readonly cursor?: string | undefined;
      },
    ) => Effect.Effect<ToolSearchResult>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const normalizeName = (name: string) => name.toLowerCase().replaceAll("-", "_");

const rank = (tool: SearchableTool, query: string, terms: readonly string[]) => {
  const name = normalizeName(tool.name);
  const aliases = tool.searchTerms?.map(normalizeName) ?? [];
  const description = tool.description.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (term === name) score += 100;
    else if (name.includes(term) || aliases.some((alias) => alias.includes(term))) score += 3;
    else if (description.includes(term)) score += 1;
  }
  return {
    tool,
    exact: query === name ? 2 : aliases.includes(query) ? 1 : 0,
    score,
    prefixed: terms.some((term) => name.startsWith(term)),
    suffix: name.endsWith(`_${query}`),
  };
};

// Only the ordered matches affect page positions. Unrelated registrations can change freely.
const pageCursor = (mode: McpToolExposureMode, query: string, names: readonly string[]) => {
  const catalog = NodeCrypto.createHash("sha256").update(JSON.stringify([mode, query, names]));
  return (position: number) =>
    `${position}.${catalog.copy().update(String(position)).digest("base64url")}`;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const { mode = "deferred", cursor } = options ?? {};
      const unqualified = query
        .trim()
        .toLowerCase()
        .replace(/^mcp__t3[-_]code__/u, "");
      const normalized = normalizeName(unqualified);
      const terms = unqualified.split(/[^a-z0-9_]+/u).filter(Boolean);
      if (
        mode === "deferred-proxy" &&
        terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
      ) {
        terms.push("schedule_task");
      }
      const matches = tools()
        .filter(
          (tool) =>
            tool.name !== TOOL_SEARCH &&
            tool.name !== TOOL_CALL &&
            (tool.isEnabled === undefined || tool.isEnabled()),
        )
        .map((tool) => rank(tool, normalized, terms))
        .filter((match) => match.score > 0 || (normalized.length > 0 && match.exact > 0))
        .sort(
          (a, b) =>
            b.exact - a.exact ||
            b.score - a.score ||
            Number(b.prefixed) - Number(a.prefixed) ||
            Number(b.suffix) - Number(a.suffix),
        );
      const cursorAt = pageCursor(
        mode,
        unqualified,
        matches.map(({ tool }) => tool.name),
      );
      const offset = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
      if (
        cursor !== undefined &&
        (!(offset > 0 && offset < matches.length) || cursor !== cursorAt(offset))
      ) {
        return {
          tools: [],
          restartRequired: true as const,
          notice:
            "The tool list or query changed, or the cursor is invalid. Restart without a cursor.",
        };
      }
      const searchResult = (page: ReadonlyArray<ListedTool>): ToolSearchResult => {
        const next = offset + page.length;
        const omitted = matches.length - next;
        if (omitted <= 0) return { tools: page };
        return {
          tools: page,
          nextCursor: cursorAt(next),
          notice: `${omitted} omitted. Repeat the query with nextCursor as cursor.`,
        };
      };
      const found = matches.slice(offset, offset + MAX_RESULTS).map((match) => match.tool);
      if (mode === "deferred-proxy") {
        const results: Array<ListedTool> = [];
        const fits = (tool: ListedTool) =>
          utf8Bytes(searchResult([...results, tool])) <= MAX_PROXY_SCHEMA_BYTES;
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (fits(withSchema)) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (fits(compact)) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return searchResult(results);
      }
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return searchResult(found.map(({ name, description }) => ({ name, description })));
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
