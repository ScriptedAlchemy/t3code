import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ThreadSearchEvidence } from "@t3tools/plugin-api/feature-evidence";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { contributions, currentContributors, type EvidenceRuntime } from "./NativeEvidence.ts";

export const bindThreadSearch = (
  runtime: EvidenceRuntime,
  environmentId: EnvironmentId,
  sessionId: string,
  current = Effect.succeed(true),
) =>
  Effect.fn("ThreadSearch.contributions")(function* (
    projectId: ProjectId,
    query: string,
    limit: number,
  ) {
    const replies = yield* contributions(
      runtime,
      ThreadSearchEvidence,
      { type: "project", environmentId, projectId },
      { query, limit },
      { sessionId, scopes: [AuthOrchestrationReadScope] },
      current,
    );
    return {
      hits: replies.flatMap(({ pluginId, value }) =>
        value.matches.slice(0, limit).map((match) => ({ ...match, relatedBy: pluginId })),
      ),
      current: (sql: SqlClient.SqlClient) => currentContributors(runtime, replies, sql, current),
    };
  });

export type EvidenceSearch = ReturnType<typeof bindThreadSearch>;
