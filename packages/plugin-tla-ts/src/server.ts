// oxlint-disable-next-line effecttsgo/node-builtin-import -- The Node remote has no host FileSystem service before the checker starts.
import * as NodeFSP from "node:fs/promises";

import type { PluginOperationJson } from "@t3tools/contracts";
import {
  FeatureContextInvocation,
  type FeatureContextImplementation,
  type FeatureContextReadError,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import type { FeatureProjectWorkerDeclaration } from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MODEL_DIRECTORY, TlaReport, TlaSnapshot, itemsCurrent, reportItems } from "./model.ts";
import {
  WORKER_ID,
  WORKER_RESOURCE_ID,
  contextDeclaration,
  identity,
  resultsOperation,
} from "./operation.ts";

declare const __TLA_TS_PROJECT_WORKER__: FeatureProjectWorkerDeclaration;

type Query<E> = (
  input: typeof PluginOperationJson.Type,
) => Effect.Effect<typeof PluginOperationJson.Type, E>;

const CONTEXT_TIMEOUT = "2500 millis";
const READ_TIMEOUT = "8 seconds";

const runCheck = <E>(query: Query<E>, timeout: Duration.Input) =>
  query({ action: "check" }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TlaReport)),
    Effect.timeoutOption(timeout),
  );

const contextQuery = Effect.gen(function* () {
  const { queryProjectWorker } = yield* FeatureContextInvocation;
  return (
    queryProjectWorker && ((input) => queryProjectWorker(WORKER_ID, WORKER_RESOURCE_ID, input))
  );
}) satisfies Effect.Effect<
  Query<FeatureContextReadError> | undefined,
  never,
  FeatureContextInvocation
>;

const collect: FeatureContextImplementation["collect"] = Effect.fn("TlaTs.collect")(function* () {
  const query = yield* contextQuery;
  if (!query) return [];
  const { readWorkspace } = yield* FeatureEvidence;
  const workspace = yield* readWorkspace;
  const directory = `${workspace.worktreePath ?? workspace.workspaceRoot}/${MODEL_DIRECTORY}`;
  const info = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(directory),
    catch: () => "unavailable" as const,
  }).pipe(Effect.option);
  if (Option.isNone(info) || !info.value.isDirectory()) return [];
  const report = yield* runCheck(query, CONTEXT_TIMEOUT);
  if (Option.isNone(report)) return [];
  const items = reportItems(report.value);
  if (items.length === 0) return [];
  const invocation = yield* FeatureContextInvocation;
  const { id, continuityEpoch } = yield* invocation.readNativeSession;
  const fresh = [];
  for (const item of items) {
    const { items: latest, coverage } = yield* invocation.queryDeliveries({
      source: { sourceId: item.sourceId },
      nativeSession: { id, continuityEpoch },
      limit: 1,
    });
    const last = latest[0];
    const known =
      coverage === "complete" &&
      last?.kind === "delivery" &&
      !last.contentErased &&
      last.receipt.status === "accepted" &&
      last.receipt.sources.some(
        (source) =>
          source.sourceId === item.sourceId && source.sourceRevision === item.sourceRevision,
      );
    if (!known) fresh.push(item);
  }
  const pendingViolation = fresh.some((item) => item.status === "violation");
  return fresh.flatMap(({ status, ...item }) =>
    pendingViolation && status === "checked" ? [] : [item],
  );
});

const revalidate: FeatureContextImplementation["revalidate"] = Effect.fn("TlaTs.revalidate")(
  function* (_request, items) {
    if (items.length === 0) return true;
    const query = yield* contextQuery;
    if (!query) return false;
    const snapshot = yield* query({ action: "revalidate" }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(TlaSnapshot)),
      Effect.timeoutOption(CONTEXT_TIMEOUT),
    );
    return Option.isSome(snapshot) && itemsCurrent(snapshot.value, items);
  },
);

const readResults = Effect.fn("TlaTs.readResults")(function* () {
  const { queryProjectWorker } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* Effect.fail("unavailable" as const);
  const report = yield* runCheck(
    (input) => queryProjectWorker(WORKER_ID, WORKER_RESOURCE_ID, input),
    READ_TIMEOUT,
  ).pipe(Effect.mapError(() => "unavailable" as const));
  if (Option.isNone(report)) return yield* Effect.fail("unavailable" as const);
  return report.value;
});

export const featurePlugin = {
  ...identity,
  target: "node",
  projectWorkers: [{ declaration: __TLA_TS_PROJECT_WORKER__, run: Effect.never }],
  contexts: [{ declaration: contextDeclaration, collect, revalidate }],
  activate: Effect.succeed([implementFeatureOperation(resultsOperation, readResults)]),
} satisfies ServerFeaturePlugin;
