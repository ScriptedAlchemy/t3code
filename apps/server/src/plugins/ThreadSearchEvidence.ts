import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ThreadSearchEvidence } from "@t3tools/plugin-api/feature-evidence";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { FeatureRuntime } from "./FeatureRuntime.ts";

const decode = Schema.decodeUnknownEffect(ThreadSearchEvidence.output);

export const bindThreadSearch = (
  runtime: Pick<FeatureRuntime["Service"], "catalog" | "invoke">,
  environmentId: EnvironmentId,
  sessionId: string,
  current = Effect.succeed(true),
) =>
  Effect.fn("ThreadSearch.contributions")(function* (
    projectId: ProjectId,
    query: string,
    limit: number,
  ) {
    const sources = runtime.catalog.flatMap(
      ({ pluginId, releaseId, generation, available, operations }) =>
        available &&
        generation &&
        operations.some(
          ({ localId, access, version, scope }) =>
            localId === ThreadSearchEvidence.localId &&
            access === "read" &&
            version === ThreadSearchEvidence.version &&
            scope === "project",
        )
          ? [{ pluginId, releaseId, generation }]
          : [],
    );
    if (!sources.length || !(yield* current)) return [];
    const replies = yield* Effect.forEach(
      sources.slice(0, 4),
      (source) =>
        runtime
          .invoke(
            {
              ...source,
              operationId: ThreadSearchEvidence.localId,
              operationVersion: ThreadSearchEvidence.version,
              requestId: SecureRandom.uuidV4Unsafe(),
              scope: { type: "project", environmentId, projectId },
              input: { query, limit },
              deadlineMs: 250,
            },
            { sessionId, scopes: [AuthOrchestrationReadScope] },
          )
          .pipe(
            Effect.flatMap(({ value }) => decode(value)),
            Effect.map(({ matches }) =>
              matches.slice(0, limit).map((match) => ({
                ...match,
                relatedBy: source.pluginId,
              })),
            ),
            Effect.orElseSucceed(() => []),
          ),
      { concurrency: 4 },
    );
    return (yield* current) ? replies.flat() : [];
  });

export type EvidenceSearch = ReturnType<typeof bindThreadSearch>;
