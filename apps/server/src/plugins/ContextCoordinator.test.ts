import { evidenceRevision, evidenceRevisionSql } from "../persistence/OrchestrationEventStore.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Option from "effect/Option";
import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import * as Ref from "effect/Ref";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  ProviderInstanceId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  ScheduledTaskId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import {
  FeatureContextInvocation,
  type FeatureContextDeclaration,
  type FeatureContextImplementation,
  type FeatureContextItem,
} from "@t3tools/plugin-api/feature-context";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import migrateContextDeliveries from "../persistence/FederationMigrations/137_FeatureContextDeliveries.ts";
import migrateDomain from "../persistence/FederationMigrations/135_FeatureDomainTransactions.ts";
import migrateContextHistory from "../persistence/FederationMigrations/143_FeatureContextHistory.ts";
import * as ContextCoordinator from "./ContextCoordinator.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";
import * as ContextRegistry from "./ContextRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import { LinkedPullRequestObservation, unavailableEvidence } from "./FeatureEvidenceHost.ts";

const scope = {
  environmentId: EnvironmentId.make("environment:context-coordinator"),
  projectId: ProjectId.make("project:context-coordinator"),
  threadId: ThreadId.make("thread:context-coordinator"),
};

const input = (
  key = "first",
  overrides: Partial<ContextCoordinator.ContextDeliveryInput> = {},
): ContextCoordinator.ContextDeliveryInput => ({
  turn: {
    projectId: scope.projectId,
    threadId: scope.threadId,
    runId: RunId.make(`run:${key}`),
    attemptId: RunAttemptId.make(`attempt:${key}`),
    messageId: MessageId.make(`message:${key}`),
    providerThreadId: ProviderThreadId.make("provider-thread:context-coordinator"),
    phase: "start",
    text: "Continue with the approved context.",
  },
  budgetBytes: 65_536,
  isCurrent: Effect.succeed(true),
  ...overrides,
});

const item = (localId: string, text: string): FeatureContextItem => ({
  localId,
  sourceId: `source:${localId}`,
  sourceRevision: "revision:1",
  text,
});

type Source = Omit<ContextRegistry.ContextRegistration, "closed">;
function source(options: {
  readonly pluginId: string;
  readonly localId?: string;
  readonly policy?: FeatureContextDeclaration["policy"];
  readonly order?: number;
  readonly maxTokens?: number;
  readonly items?: ReadonlyArray<FeatureContextItem>;
  readonly collect?: FeatureContextImplementation["collect"];
  readonly revalidate?: FeatureContextImplementation["revalidate"];
  readonly readDomainSnapshot?: FeatureContextInvocation["Service"]["readDomainSnapshot"];
  readonly evidence?: Source["evidence"];
  readonly evidenceVersion?: Source["evidenceVersion"];
  readonly transition?: FeatureContextImplementation["transition"];
}): Source {
  const declaration: FeatureContextDeclaration = {
    localId: options.localId ?? "context",
    version: 1,
    order: options.order ?? 0,
    policy: options.policy ?? "required",
    maxTokens: options.maxTokens ?? 4_096,
    phases: ["start", "steer"],
    ...(options.transition === undefined ? {} : { sessionTransition: "1" as const }),
  };
  return {
    pluginId: options.pluginId,
    releaseId: "context-v1",
    generation: `activation:${options.pluginId}`,
    evidenceVersion: options.evidenceVersion ?? "1",
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
    declaration,
    implementation: {
      declaration,
      ...(options.transition === undefined ? {} : { transition: options.transition }),
      collect:
        options.collect ??
        (() => Effect.succeed(options.items ?? [item("policy", "Use approved policy.")])),
      revalidate: options.revalidate ?? (() => Effect.succeed(true)),
    },
    invocation: (request) => ({
      scope: request.scope,
      readDomainSnapshot:
        options.readDomainSnapshot ?? (() => Effect.die("This fixture has no domain reads.")),
      readDeliveries: Effect.succeed([]),
      readNativeSession: Effect.succeed({
        id: "native-session:fixture",
        continuityEpoch: 0,
        retention: "unknown",
      }),
      queryDeliveries: () =>
        Effect.succeed({
          items: [],
          watermark: 0,
          nextCursor: null,
          coverage: "complete" as const,
        }),
      readDeliveryObservations: () =>
        Effect.succeed({ items: [], watermark: 0, cursor: "", hasMore: false }),
    }),
    isCurrent: () => true,
  };
}

const selectionFor = (sources: ReadonlyArray<Source>): FeaturePluginSelection => ({
  format: 1,
  plugins: sources.map((entry) => ({
    enabled: true,
    release: {
      format: 6,
      pluginId: entry.pluginId,
      releaseId: entry.releaseId,
      hostApiVersion: "1",
      effectVersion: "4.1.6",
      reactVersion: "19.2.4",
      contexts: [entry.declaration],
      operations: [],
      contributions: [],
      artifacts: {
        node: {
          entry: "https://plugins.example.test/context/mf-manifest.json",
          expose: "./context",
        },
      },
    },
  })),
});

const harness = Effect.fn("ContextCoordinator.test.harness")(function* (
  sources: ReadonlyArray<Source>,
  options: {
    readonly wrapStore?:
      | ((
          store: ContextDeliveryStore.ContextDeliveryStore["Service"],
        ) => ContextDeliveryStore.ContextDeliveryStore["Service"])
      | undefined;
    readonly environmentId?: EnvironmentId;
  } = {},
) {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const storeLayer = Layer.mergeAll(ContextDeliveryStore.layer, DomainStore.layer).pipe(
    Layer.provideMerge(
      Layer.effectDiscard(
        migrateDomain.pipe(
          Effect.andThen(migrateContextDeliveries),
          Effect.andThen(migrateContextHistory),
        ),
      ).pipe(Layer.provideMerge(database)),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const infrastructure = yield* Layer.build(
    Layer.mergeAll(ContextRegistry.layer, storeLayer).pipe(Layer.fresh),
  );
  const registry = Context.get(infrastructure, ContextRegistry.ContextRegistry);
  const store = Context.get(infrastructure, ContextDeliveryStore.ContextDeliveryStore);
  yield* registry.configure(selectionFor(sources));
  const lifetime = yield* Effect.scope;
  const activations = new Map<string, Scope.Closeable>();
  for (const entry of sources) {
    const activation = yield* Scope.fork(lifetime);
    activations.set(entry.pluginId, activation);
    yield* registry.register(entry).pipe(Scope.provide(activation));
  }
  yield* registry.finish;
  const coordinatorContext = yield* Layer.build(
    ContextCoordinator.layer.pipe(
      Layer.provide(Layer.succeed(ContextRegistry.ContextRegistry, registry)),
      Layer.provide(
        Layer.succeed(
          ContextDeliveryStore.ContextDeliveryStore,
          options.wrapStore?.(store) ?? store,
        ),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(options.environmentId ?? scope.environmentId),
        }),
      ),
    ),
  );
  return {
    coordinator: Context.get(coordinatorContext, ContextCoordinator.ContextCoordinator),
    store,
    registry,
    domains: Context.get(infrastructure, DomainStore.DomainStore),
    sql: Context.get(infrastructure, SqlClient.SqlClient),
    close: (pluginId: string) => Scope.close(activations.get(pluginId)!, Exit.void),
  };
});

class ProviderFailure extends Schema.TaggedError<
  ProviderFailure,
  { readonly brand: unique symbol }
>()("ContextTestProviderFailure", {
  kind: Schema.Literals(["refused", "unknown"]),
}) {}
const classifyFailure = (error: ProviderFailure) =>
  error.kind === "refused" ? ("unsent" as const) : ("uncertain" as const);

describe("coordinated plugin context", () => {
  it.effect.each(["ready", "wrong-coverage", "changed-source", "oversized"] as const)(
    "fences native-session transition summaries against canonical coverage: %s",
    (mode) =>
      Effect.gen(function* () {
        let revision = "core:1";
        let policyCurrent = true;
        const { coordinator, close } = yield* harness(
          [
            source({
              pluginId: "example/summary",
              evidence: () => ({
                ...unavailableEvidence("unavailable"),
                readWorkspace: Effect.sync(() => ({
                  scope,
                  revision,
                  watermark: 1,
                  projectTitle: "Project",
                  threadTitle: "Thread",
                  workspaceRoot: "/project",
                  cwd: "/project",
                  worktreePath: null,
                  branch: null,
                  projectDeleted: false,
                  threadDeleted: false,
                  projectArchived: false,
                  threadArchived: false,
                })),
              }),
              transition: (request) =>
                Effect.sync(() => {
                  if (mode === "changed-source") revision = "core:2";
                  return {
                    action: "restart" as const,
                    coverage: {
                      ...request.coverage,
                      throughRunOrdinal: mode === "wrong-coverage" ? 9 : 2,
                    },
                    summary:
                      mode === "oversized" ? "x".repeat(2_000) : "Preserved decisions and work.",
                  };
                }),
            }),
          ],
          {
            wrapStore: (store) => ({
              ...store,
              checkSources: (sources) =>
                Effect.succeed(sources.filter((source) => source.revision !== revision)),
            }),
          },
        );
        const result = yield* coordinator
          .prepareSessionTransition({
            turn: { ...input().turn, nativeThreadId: "native:before" },
            coverage: Effect.succeed({ fromRunOrdinal: 1, throughRunOrdinal: 2 }),
            budgetBytes: 1_024,
            isCurrent: Effect.succeed(true),
            isGenerationCurrent: () => policyCurrent,
          })
          .pipe(Effect.result);
        if (mode !== "ready") {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { reason: mode === "changed-source" ? "stale" : "invalid-source" },
          });
          return;
        }
        expect(result).toMatchObject({
          _tag: "Success",
          success: { _tag: "Some", value: { summary: "Preserved decisions and work." } },
        });
        if (result._tag !== "Success" || result.success._tag !== "Some") return;
        const pin = result.success.value;
        expect(yield* pin.isCurrent).toBe(true);
        expect(pin.isGenerationCurrent()).toBe(true);
        policyCurrent = false;
        expect(pin.isGenerationCurrent()).toBe(false);
        expect(yield* pin.isCurrent).toBe(false);
        policyCurrent = true;
        revision = "core:2";
        expect(yield* pin.isCurrent).toBe(false);
        revision = "core:1";
        yield* close("example/summary");
        expect(yield* pin.isCurrent).toBe(false);
        expect(pin.isGenerationCurrent()).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["required", "optional", "unchanged"] as const)(
    "rechecks v3 evidence after a later contributor runs (%s)",
    (mode) =>
      Effect.gen(function* () {
        let revision = "core:1";
        let revalidations = 0;
        const { coordinator, store } = yield* harness(
          [
            source({
              pluginId: "example/evidence",
              policy: mode === "optional" ? "optional" : "required",
              evidenceVersion: "3",
              order: 0,
              evidence: () => ({
                ...unavailableEvidence("unavailable"),
                readWorkspace: Effect.sync(() => ({
                  scope,
                  revision,
                  watermark: 1,
                  projectTitle: "Project",
                  threadTitle: "Thread",
                  workspaceRoot: "/project",
                  cwd: "/project",
                  worktreePath: null,
                  branch: null,
                  projectDeleted: false,
                  threadDeleted: false,
                  projectArchived: false,
                  threadArchived: false,
                })),
              }),
              collect: () =>
                Effect.gen(function* () {
                  const evidence = yield* FeatureEvidence;
                  const snapshot = yield* evidence.readWorkspace;
                  return [
                    {
                      ...item("source", "Derived from canonical evidence."),
                      sourceRevision: snapshot.revision,
                    },
                  ];
                }),
            }),
            source({
              pluginId: "example/later",
              order: 1,
              revalidate: () =>
                Effect.sync(() => {
                  revalidations += 1;
                  if (revalidations === 2 && mode !== "unchanged") revision = "core:2";
                  return true;
                }),
            }),
          ],
          {
            wrapStore: (store) => ({
              ...store,
              checkSources: (sources, current) =>
                Effect.gen(function* () {
                  for (const source of sources) {
                    if ("evidenceVersion" in source) expect(source.evidenceVersion).toBe("3");
                  }
                  const changed = yield* store.checkSources(
                    sources.filter((entry) => !("scope" in entry)),
                    current,
                  );
                  return [
                    ...changed,
                    ...sources.filter((entry) => "scope" in entry && entry.revision !== revision),
                  ];
                }),
            }),
          },
        );
        const sent: string[] = [];
        const result = yield* Effect.result(
          coordinator.deliver(
            input(),
            (context) =>
              Effect.sync(() => {
                sent.push(context);
              }),
            classifyFailure,
          ),
        );
        const receipts = yield* store.read(scope);
        if (mode === "required") {
          expect(Result.isFailure(result) && result.failure).toMatchObject({ reason: "stale" });
          expect(sent).toEqual([]);
          expect(receipts.every((receipt) => receipt.status === "unsent")).toBe(true);
        } else {
          expect(Result.isSuccess(result)).toBe(true);
          expect(sent).toHaveLength(1);
          expect(sent[0]).toContain("Use approved policy.");
          expect(sent[0]?.includes("Derived from canonical evidence.")).toBe(mode === "unchanged");
          const accepted = receipts.find((receipt) => receipt.status === "accepted");
          expect(
            accepted?.plan
              .flatMap((entry) => entry.items.map((item) => item.sourceRevision))
              .includes("core:1"),
          ).toBe(mode === "unchanged");
        }
      }).pipe(Effect.scoped),
  );
  it.effect.each(["required", "optional"] as const)(
    "fences %s context that reads a checkout using a saved evidence revision",
    (policy) =>
      Effect.gen(function* () {
        const savedRevision = "core:2:1";
        let revision = savedRevision;
        let revalidations = 0;
        const { coordinator, store } = yield* harness(
          [
            source({
              pluginId: "example/checkout",
              policy,
              evidenceVersion: "3",
              evidence: () => ({
                ...unavailableEvidence("unavailable"),
                readCheckoutIdentity: () =>
                  Effect.succeed({ digest: "a".repeat(64), binding: "b".repeat(64) }),
              }),
              collect: () =>
                Effect.gen(function* () {
                  const evidence = yield* FeatureEvidence;
                  yield* evidence.readCheckoutIdentity!(savedRevision);
                  return [
                    {
                      ...item("checkout", "Saved checkout context."),
                      sourceRevision: savedRevision,
                    },
                  ];
                }),
            }),
            source({
              pluginId: "example/later",
              order: 1,
              revalidate: () =>
                Effect.sync(() => {
                  if (++revalidations === 2) revision = "core:2:2";
                  return true;
                }),
            }),
          ],
          {
            wrapStore: (store) => ({
              ...store,
              checkSources: (sources) =>
                Effect.succeed(sources.filter((source) => source.revision !== revision)),
            }),
          },
        );
        const sent: string[] = [];
        const result = yield* coordinator
          .deliver(
            input(),
            (context) =>
              Effect.sync(() => {
                sent.push(context);
              }),
            classifyFailure,
          )
          .pipe(Effect.result);
        const receipts = yield* store.read(scope);
        if (policy === "required") {
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "stale" } });
          expect(sent).toEqual([]);
          expect(receipts.map(({ status }) => status)).toEqual(["unsent"]);
        } else {
          expect(Result.isSuccess(result)).toBe(true);
          expect(sent).toEqual([
            "[Plugin context: example/later/context/policy]\nUse approved policy.",
          ]);
          expect(
            receipts
              .find(({ status }) => status === "accepted")
              ?.plan.map(({ pluginId }) => pluginId),
          ).toEqual(["example/later"]);
        }
      }).pipe(Effect.scoped),
  );
  it.effect.each(
    (["required", "optional"] as const).flatMap((policy) =>
      (["before", "after"] as const).map((when) => ({ policy, when })),
    ),
  )(
    "withholds $policy context erased $when reservation even without a revision change",
    ({ policy, when }) =>
      Effect.gen(function* () {
        const erased = "example/erased";
        const current = "example/current";
        const citation = item("policy", "Withdrawn policy.");
        const { coordinator, store } = yield* harness(
          [
            source({ pluginId: erased, policy, items: [citation] }),
            // The same source ID in a different plugin must remain eligible.
            source({ pluginId: current, order: 1 }),
          ],
          {
            wrapStore: (journal) => ({
              ...journal,
              begin: (request, plan) => {
                const erase = journal.eraseSource(scope, erased, citation.sourceId);
                const reserve = journal.begin(request, plan);
                return when === "before"
                  ? erase.pipe(Effect.andThen(reserve))
                  : reserve.pipe(Effect.tap(() => erase));
              },
            }),
          },
        );
        const sent: string[] = [];
        const result = yield* coordinator
          .deliver(input(), (text) => Effect.sync(() => sent.push(text)), classifyFailure)
          .pipe(Effect.result);
        const receipts = yield* store.read(scope);
        const unsent = receipts.filter(({ status }) => status === "unsent");
        expect(unsent).toHaveLength(when === "before" ? 0 : 1);
        if (when === "after") {
          expect(unsent[0]?.plan.find(({ pluginId }) => pluginId === erased)?.items).toEqual([
            { ...citation, text: "" },
          ]);
        }
        if (policy === "required") {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { reason: "stale" },
          });
          expect(sent).toEqual([]);
          expect(receipts).toHaveLength(unsent.length);
        } else {
          expect(Result.isSuccess(result)).toBe(true);
          expect(sent).toEqual([
            "[Plugin context: example/current/context/policy]\nUse approved policy.",
          ]);
          expect(receipts).toHaveLength(unsent.length + 1);
          expect(receipts.find(({ status }) => status === "accepted")?.plan).toMatchObject([
            { pluginId: current, items: [item("policy", "Use approved policy.")] },
          ]);
        }
      }).pipe(Effect.scoped),
  );
  it.effect("delivers required context after successive optional invalidations", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const healthy = source({
        pluginId: "example/healthy",
        items: [item("healthy", "Current required context.")],
      });
      const optional = [1, 2, 3].map((pass) =>
        source({
          pluginId: `example/optional-${pass}`,
          order: pass,
          policy: "optional",
          revalidate: () => Effect.sync(() => attempts < pass),
        }),
      );
      const { coordinator, store } = yield* harness([healthy, ...optional]);
      const sent = yield* coordinator.deliver(
        input("successive-invalidations", {
          onPrepared: () => {
            attempts += 1;
          },
        }),
        Effect.succeed,
        classifyFailure,
      );
      expect(sent).toBe(
        "[Plugin context: example/healthy/context/healthy]\nCurrent required context.",
      );
      const receipts = yield* store.read(scope);
      expect(receipts.map(({ status }) => status).sort()).toEqual([
        "accepted",
        "unsent",
        "unsent",
        "unsent",
      ]);
      expect(
        receipts.find(({ status }) => status === "accepted")?.plan.map(({ pluginId }) => pluginId),
      ).toEqual(["example/healthy"]);
    }).pipe(Effect.scoped),
  );
  it.effect.each(["required", "optional"] as const)(
    "drops a %s PR-only contribution when a later contributor replaces the local link",
    (policy) =>
      Effect.gen(function* () {
        const linkKey = { host: "github.com", repository: "example/repo", number: 7 };
        let linkRevision = "core:1";
        let revalidations = 0;
        const { coordinator } = yield* harness(
          [
            source({
              pluginId: "example/pr",
              policy,
              evidenceVersion: "3",
              evidence: () => ({
                ...unavailableEvidence("unavailable"),
                readLinkedPullRequest: () =>
                  Effect.gen(function* () {
                    const observer = yield* Effect.serviceOption(LinkedPullRequestObservation);
                    if (observer._tag === "Some")
                      observer.value.record({ scope, linkKey, revision: linkRevision });
                    return {
                      linkKey,
                      revision: linkRevision,
                      part: "checks" as const,
                      value: null,
                    };
                  }),
              }),
              collect: () =>
                Effect.gen(function* () {
                  const evidence = yield* FeatureEvidence;
                  yield* evidence.readLinkedPullRequest({ linkKey, part: "checks" });
                  return [item("checks", "PR checks unavailable")];
                }),
            }),
            source({
              pluginId: "example/later",
              order: 1,
              revalidate: () =>
                Effect.sync(() => {
                  if (++revalidations === 2) linkRevision = "core:10";
                  return true;
                }),
            }),
          ],
          {
            wrapStore: (store) => ({
              ...store,
              checkSources: (sources) =>
                Effect.succeed(
                  sources.filter(
                    (source) =>
                      "linkKey" in source &&
                      source.linkKey.number === 7 &&
                      source.revision !== linkRevision,
                  ),
                ),
            }),
          },
        );
        const sent: string[] = [];
        const result = yield* coordinator
          .deliver(
            input(),
            (text) =>
              Effect.sync(() => {
                sent.push(text);
              }),
            classifyFailure,
          )
          .pipe(Effect.result);
        if (policy === "required") {
          expect(Result.isFailure(result) && result.failure).toMatchObject({ reason: "stale" });
          expect(sent).toEqual([]);
        } else {
          expect(Result.isSuccess(result)).toBe(true);
          expect(sent).toHaveLength(1);
          expect(sent[0]).toContain("Use approved policy.");
          expect(sent[0]).not.toContain("PR checks unavailable");
        }
      }).pipe(Effect.scoped),
  );
  it.effect("accepts a long prompt on a server with no context contributors", () =>
    Effect.gen(function* () {
      const { coordinator, store } = yield* harness([]);
      const longText = "x".repeat(256_001);
      const turn = {
        projectId: scope.projectId,
        threadId: scope.threadId,
        runId: RunId.make("run:long"),
        attemptId: RunAttemptId.make("attempt:long"),
        messageId: MessageId.make("message:long"),
        providerThreadId: ProviderThreadId.make("provider-thread:context-coordinator"),
        phase: "start" as const,
        text: longText,
      };
      yield* coordinator.checkReplay(turn);
      expect(yield* coordinator.hasContributors("start")).toBe(false);
      const sent: string[] = [];
      expect(
        yield* coordinator.deliver(
          { turn, budgetBytes: 65_536, isCurrent: Effect.succeed(true) },
          (context) =>
            Effect.sync(() => {
              sent.push(context);
            }),
          classifyFailure,
        ),
      ).toBe(undefined);
      expect(sent).toEqual([""]);
      // No contributor ran, so nothing about the prompt needs journaling.
      expect(yield* store.read(scope)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a long prompt out of the journal after its last contributor is disabled", () =>
    Effect.gen(function* () {
      const { coordinator, store, registry } = yield* harness([
        source({ pluginId: "example/policy", items: [item("policy", "Policy.")] }),
      ]);
      const sent: string[] = [];
      const send = (context: string) =>
        Effect.sync(() => {
          sent.push(context);
        });
      // The first attempt is refused before the provider, so the same turn may be retried.
      yield* coordinator
        .deliver(
          input("retry"),
          () => Effect.fail(new ProviderFailure({ kind: "refused" })),
          classifyFailure,
        )
        .pipe(Effect.result);
      expect((yield* store.read(scope)).map((receipt) => receipt.status)).toEqual(["unsent"]);
      yield* registry.configure({ format: 1, plugins: [] });
      const longText = "x".repeat(256_001);
      const turn = {
        projectId: scope.projectId,
        threadId: scope.threadId,
        runId: RunId.make("run:retry"),
        attemptId: RunAttemptId.make("attempt:retry"),
        messageId: MessageId.make("message:retry"),
        providerThreadId: ProviderThreadId.make("provider-thread:context-coordinator"),
        phase: "start" as const,
        text: longText,
      };
      yield* coordinator.checkReplay(turn);
      yield* coordinator.deliver(
        { turn, budgetBytes: 65_536, isCurrent: Effect.succeed(true) },
        send,
        classifyFailure,
      );
      expect(sent).toEqual([""]);
      const receipts = yield* store.read(scope);
      expect(receipts.map((receipt) => receipt.status).sort()).toEqual(["accepted", "unsent"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { policy: "required", when: "collect" },
    { policy: "optional", when: "collect" },
    { policy: "required", when: "journal" },
    { policy: "optional", when: "journal" },
    { policy: "required", when: "onPrepared" },
    { policy: "optional", when: "onPrepared" },
  ] as const)(
    "handles $policy source deletion during $when before contacting the provider",
    ({ policy, when }) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const barrier = Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        let exists = true;
        const deleted = source({
          pluginId: "example/deleted",
          policy,
          collect: () =>
            Effect.gen(function* () {
              const snapshot = [item("deleted", "Deleted source must never reach the provider.")];
              if (when === "collect") yield* barrier;
              return snapshot;
            }),
          revalidate: () => Effect.sync(() => exists),
        });
        const healthy = source({
          pluginId: "example/healthy",
          order: 1,
          items: [item("healthy", "Current required context.")],
        });
        const { coordinator, store } = yield* harness([deleted, healthy], {
          wrapStore:
            when === "journal"
              ? (store) => ({
                  ...store,
                  begin: (request, plan) =>
                    store.begin(request, plan).pipe(Effect.tap(() => barrier)),
                })
              : undefined,
        });
        const sent: string[] = [];
        const delivery = yield* coordinator
          .deliver(
            input(
              "deleted",
              when === "onPrepared"
                ? {
                    onPrepared: () => {
                      exists = false;
                    },
                  }
                : {},
            ),
            (context) =>
              Effect.sync(() => {
                sent.push(context);
                return "sent";
              }),
            classifyFailure,
          )
          .pipe(Effect.result, Effect.forkChild);
        if (when !== "onPrepared") {
          yield* Deferred.await(reached);
          exists = false;
          yield* Deferred.succeed(resume, undefined);
        }
        const outcome = yield* Fiber.join(delivery);
        const receipts = yield* store.read(scope);
        if (policy === "required") {
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome)) expect(outcome.failure).toMatchObject({ reason: "stale" });
          expect(sent).toEqual([]);
          if (when === "collect") expect(receipts).toEqual([]);
          else expect(receipts.length).toBeGreaterThan(0);
          expect(receipts.every((receipt) => receipt.status === "unsent")).toBe(true);
        } else {
          expect(outcome).toMatchObject({ _tag: "Success", success: "sent" });
          expect(sent).toHaveLength(1);
          expect(sent[0]).toContain("Current required context.");
          expect(sent[0]).not.toContain("Deleted source");
          const accepted = receipts.filter((receipt) => receipt.status === "accepted");
          expect(accepted).toHaveLength(1);
          expect(accepted[0]?.plan.map((entry) => entry.pluginId)).toEqual(["example/healthy"]);
          expect(
            receipts
              .filter((receipt) => receipt.status !== "accepted")
              .every((receipt) => receipt.status === "unsent"),
          ).toBe(true);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "orders contributors and items independently of release selection and registration order",
    () =>
      Effect.gen(function* () {
        const sources = [
          source({ pluginId: "example/b", order: 0, items: [item("b", "B policy.")] }),
          source({ pluginId: "example/z", order: -1, items: [item("z", "First policy.")] }),
          source({
            pluginId: "example/a",
            order: 0,
            items: [item("z", "A last."), item("a", "A first.")],
          }),
        ];
        const outputs: string[] = [];
        for (const selected of [sources, [...sources].reverse()]) {
          const { coordinator } = yield* harness(selected);
          outputs.push(yield* coordinator.deliver(input(), Effect.succeed, classifyFailure));
        }
        expect(outputs[0]).toBe(outputs[1]);
        expect(outputs[0]?.match(/\[Plugin context: ([^\]]+)\]/g)).toEqual([
          "[Plugin context: example/z/context/z]",
          "[Plugin context: example/a/context/a]",
          "[Plugin context: example/a/context/z]",
          "[Plugin context: example/b/context/b]",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reserves the global byte budget for all required sources before earlier optional context",
    () =>
      Effect.gen(function* () {
        const { coordinator, store } = yield* harness([
          source({
            pluginId: "example/optional",
            policy: "optional",
            order: -10,
            items: [item("extra", "é".repeat(40))],
          }),
          source({ pluginId: "example/alpha", items: [item("policy", "Mandatory alpha.")] }),
          source({ pluginId: "example/beta", items: [item("policy", "Mandatory beta.")] }),
        ]);
        const context = yield* coordinator.deliver(
          input("budget", { budgetBytes: 200 }),
          Effect.succeed,
          classifyFailure,
        );
        expect(context).toContain("Mandatory alpha.");
        expect(context).toContain("Mandatory beta.");
        expect(context).not.toContain("example/optional");
        expect(new TextEncoder().encode(context).byteLength).toBeLessThanOrEqual(200);
        expect(
          (yield* store.read(scope))[0]?.plan
            .filter((entry) => entry.items.length > 0)
            .map((entry) => entry.pluginId),
        ).toEqual(["example/alpha", "example/beta"]);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["optional", "required"] as const)(
    "checks the remaining budget after reserving %s context",
    (policy) =>
      Effect.gen(function* () {
        const { coordinator, store } = yield* harness([
          source({ pluginId: "example/policy", items: [item("rule", "Required rule.")] }),
          source({ pluginId: "example/extra", policy, items: [item("extra", "é".repeat(100))] }),
        ]);
        let available = 1_024;
        const sent: string[] = [];
        const result = yield* coordinator
          .deliver(
            input("shrink", {
              budgetBytes: Effect.sync(() => available),
              onPrepared: () => {
                available = 100;
              },
            }),
            (text) => Effect.sync(() => sent.push(text)),
            classifyFailure,
          )
          .pipe(Effect.result);
        const receipts = yield* store.read(scope);
        if (policy === "required") {
          expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "budget" } });
          expect(sent).toEqual([]);
          expect(receipts).toMatchObject([{ status: "unsent" }]);
        } else {
          expect(Result.isSuccess(result)).toBe(true);
          expect(sent).toHaveLength(1);
          expect(sent[0]).toContain("Required rule.");
          expect(sent[0]).not.toContain("example/extra");
          expect(receipts.map(({ status }) => status).sort()).toEqual(["accepted", "unsent"]);
          const accepted = receipts.find(({ status }) => status === "accepted");
          expect(
            accepted?.plan.filter(({ items }) => items.length).map(({ pluginId }) => pluginId),
          ).toEqual(["example/policy"]);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a required contribution that cannot fit instead of sending a partial policy",
    () =>
      Effect.gen(function* () {
        const { coordinator, store } = yield* harness([
          source({
            pluginId: "example/policy",
            items: [item("policy", "Required policy ".repeat(32))],
          }),
        ]);
        let sends = 0;
        const failure = yield* coordinator
          .deliver(
            input("budget", { budgetBytes: 100 }),
            () =>
              Effect.sync(() => {
                sends++;
              }),
            classifyFailure,
          )
          .pipe(Effect.flip);
        expect(failure).toMatchObject({ reason: "budget" });
        expect(sends).toBe(0);
        expect(yield* store.read(scope)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("permits a refused send to retry but suppresses duplicates after acceptance", () =>
    Effect.gen(function* () {
      const { coordinator, store } = yield* harness([source({ pluginId: "example/policy" })]);
      let sends = 0;
      const refused = yield* coordinator
        .deliver(
          input(),
          () =>
            Effect.sync(() => {
              sends++;
            }).pipe(Effect.andThen(Effect.fail(new ProviderFailure({ kind: "refused" })))),
          classifyFailure,
        )
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ kind: "refused" });
      expect((yield* store.read(scope))[0]?.status).toBe("unsent");
      const send = () =>
        Effect.sync(() => {
          sends++;
          return "accepted";
        });
      expect(yield* coordinator.deliver(input(), send, classifyFailure)).toBe("accepted");
      expect(
        yield* coordinator.deliver(input(), send, classifyFailure).pipe(Effect.flip),
      ).toMatchObject({ reason: "already-delivered" });
      expect(sends).toBe(2);
      expect((yield* store.read(scope)).map((receipt) => receipt.status).sort()).toEqual([
        "accepted",
        "unsent",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("retains uncertainty and suppresses replay when provider acceptance is unknown", () =>
    Effect.gen(function* () {
      const { coordinator, store } = yield* harness([source({ pluginId: "example/policy" })]);
      let sends = 0;
      const send = () =>
        Effect.sync(() => {
          sends++;
        }).pipe(Effect.andThen(Effect.fail(new ProviderFailure({ kind: "unknown" }))));
      expect(
        yield* coordinator.deliver(input(), send, classifyFailure).pipe(Effect.flip),
      ).toMatchObject({ kind: "unknown" });
      expect((yield* store.read(scope))[0]?.status).toBe("uncertain");
      expect(
        yield* coordinator.deliver(input(), send, classifyFailure).pipe(Effect.flip),
      ).toMatchObject({ reason: "uncertain" });
      expect(sends).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "records an interrupted provider call as uncertain before allowing another caller",
    () =>
      Effect.gen(function* () {
        const { coordinator, store } = yield* harness([source({ pluginId: "example/policy" })]);
        const entered = yield* Deferred.make<void>();
        const pending = yield* coordinator
          .deliver(
            input(),
            () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            classifyFailure,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(pending);
        expect((yield* store.read(scope))[0]?.status).toBe("uncertain");
        let sends = 0;
        expect(
          yield* coordinator
            .deliver(
              input(),
              () =>
                Effect.sync(() => {
                  sends++;
                }),
              classifyFailure,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "uncertain" });
        expect(sends).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "retains a dropped provider turn when the pending send subsequently reports acceptance",
    () =>
      Effect.gen(function* () {
        const { coordinator, store } = yield* harness([source({ pluginId: "example/policy" })]);
        const entered = yield* Deferred.make<void>();
        const complete = yield* Deferred.make<void>();
        let deliveryId = "";
        const pending = yield* coordinator
          .deliver(
            input("drop", {
              onPrepared: (id) => {
                deliveryId = id;
              },
            }),
            () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(complete)),
                Effect.as("accepted"),
              ),
            classifyFailure,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        expect(deliveryId).not.toBe("");
        yield* coordinator.dropped(deliveryId);
        yield* Deferred.succeed(complete, undefined);
        expect(yield* Fiber.join(pending)).toBe("accepted");
        expect((yield* store.read(scope))[0]).toMatchObject({ deliveryId, status: "dropped" });
      }).pipe(Effect.scoped),
  );

  it.effect.each(["required", "optional"] as const)(
    "closes an in-flight %s source with its activation",
    (policy) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const { coordinator, store, close } = yield* harness([
          source({
            pluginId: "example/closing",
            policy,
            collect: () =>
              Effect.acquireUseRelease(
                Deferred.succeed(entered, undefined),
                () => Effect.never,
                () => Deferred.succeed(released, undefined),
              ),
          }),
        ]);
        const sent: string[] = [];
        const delivery = yield* coordinator
          .deliver(
            input(),
            (context) =>
              Effect.sync(() => {
                sent.push(context);
              }),
            classifyFailure,
          )
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(entered);
        yield* close("example/closing");
        const outcome = yield* Fiber.join(delivery);
        yield* Deferred.await(released);
        if (policy === "required") {
          expect(Result.isFailure(outcome)).toBe(true);
          if (Result.isFailure(outcome))
            expect(outcome.failure).toMatchObject({ reason: "unavailable" });
          expect(sent).toEqual([]);
          expect(yield* store.read(scope)).toEqual([]);
        } else {
          expect(Result.isSuccess(outcome)).toBe(true);
          expect(sent).toEqual([""]);
          expect(yield* store.read(scope)).toMatchObject([{ status: "accepted", plan: [] }]);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("fences a host turn invalidated while its delivery receipt is being committed", () =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const { coordinator, store } = yield* harness([source({ pluginId: "example/policy" })], {
        wrapStore: (store) => ({
          ...store,
          begin: (request, plan) =>
            store.begin(request, plan).pipe(
              Effect.tap(() => Deferred.succeed(prepared, undefined)),
              Effect.tap(() => Deferred.await(resume)),
            ),
        }),
      });
      let current = true;
      let sends = 0;
      const delivery = yield* coordinator
        .deliver(
          input("closed-turn", { isCurrent: Effect.sync(() => current) }),
          () =>
            Effect.sync(() => {
              sends++;
            }),
          classifyFailure,
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(prepared);
      current = false;
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(delivery);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure).toMatchObject({ reason: "stale" });
      expect(sends).toBe(0);
      expect((yield* store.read(scope)).map((receipt) => receipt.status)).toEqual(["unsent"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { outcome: "accepted", next: "disabled" },
    { outcome: "accepted", next: "empty" },
    { outcome: "uncertain", next: "disabled" },
    { outcome: "uncertain", next: "empty" },
  ] as const)(
    "keeps $outcome receipts authoritative after contributors become $next",
    ({ outcome, next }) =>
      Effect.gen(function* () {
        let items: ReadonlyArray<FeatureContextItem> = [item("policy", "Original policy.")];
        const { coordinator, registry, store } = yield* harness([
          source({
            pluginId: "example/policy",
            collect: () => Effect.sync(() => items),
          }),
        ]);
        let sends = 0;
        yield* coordinator
          .deliver(
            input(),
            () =>
              Effect.sync(() => {
                sends++;
              }).pipe(
                Effect.andThen(
                  outcome === "accepted"
                    ? Effect.void
                    : Effect.fail(new ProviderFailure({ kind: "unknown" })),
                ),
              ),
            classifyFailure,
          )
          .pipe(Effect.result);
        if (next === "disabled") yield* registry.configure({ format: 1, plugins: [] });
        else items = [];
        expect(
          yield* coordinator
            .deliver(
              input(),
              () =>
                Effect.sync(() => {
                  sends++;
                }),
              classifyFailure,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: outcome === "accepted" ? "already-delivered" : "uncertain" });
        expect(sends).toBe(1);
        expect(yield* store.read(scope)).toMatchObject([{ status: outcome }]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks a reservation unsent when cancelled before the provider call and permits a retry",
    () =>
      Effect.gen(function* () {
        const reserved = yield* Deferred.make<void>();
        let hasReservation = false;
        const { coordinator, store } = yield* harness([
          source({
            pluginId: "example/policy",
            revalidate: () =>
              Effect.gen(function* () {
                if (hasReservation) {
                  yield* Deferred.succeed(reserved, undefined);
                  return yield* Effect.never;
                }
                return true;
              }),
          }),
        ]);
        let sends = 0;
        const send = () =>
          Effect.sync(() => {
            sends++;
            return "accepted";
          });
        const pending = yield* coordinator
          .deliver(
            input("first", {
              onPrepared: () => {
                hasReservation = true;
              },
            }),
            send,
            classifyFailure,
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(reserved);
        yield* Fiber.interrupt(pending);
        expect(sends).toBe(0);
        expect(yield* store.read(scope)).toMatchObject([{ status: "unsent" }]);
        hasReservation = false;
        expect(yield* coordinator.deliver(input(), send, classifyFailure)).toBe("accepted");
        expect(sends).toBe(1);
        expect((yield* store.read(scope)).map((receipt) => receipt.status).sort()).toEqual([
          "accepted",
          "unsent",
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["collect", "revalidate"] as const)(
    "times out optional %s work without aborting the turn",
    (phase) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const slow = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        const { coordinator, store } = yield* harness([
          source({
            pluginId: "example/slow",
            policy: "optional",
            order: -1,
            collect: () =>
              phase === "collect" ? slow : Effect.succeed([item("slow", "Slow optional context.")]),
            revalidate: () => (phase === "revalidate" ? slow : Effect.succeed(true)),
          }),
          source({
            pluginId: "example/required",
            items: [item("policy", "Required context remains available.")],
          }),
        ]);
        const pending = yield* coordinator
          .deliver(input(), Effect.succeed, classifyFailure)
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* TestClock.adjust("5 seconds");
        const context = yield* Fiber.join(pending);
        expect(context).toContain("Required context remains available.");
        expect(context).not.toContain("Slow optional context.");
        expect((yield* store.read(scope))[0]).toMatchObject({ status: "accepted" });
      }).pipe(Effect.scoped),
  );

  it.effect("releases every plugin callback scope before entering provider I/O", () =>
    Effect.gen(function* () {
      let active = 0;
      const released: string[] = [];
      const resource = (phase: string) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            active++;
          }),
          () =>
            Effect.sync(() => {
              active--;
              released.push(phase);
            }),
        );
      const { coordinator } = yield* harness([
        source({
          pluginId: "example/scoped",
          collect: () => resource("collect").pipe(Effect.as([item("policy", "Scoped policy.")])),
          revalidate: () => resource("revalidate").pipe(Effect.as(true)),
        }),
      ]);
      yield* coordinator.deliver(
        input(),
        () =>
          Effect.sync(() => {
            expect(active).toBe(0);
            expect(released).toContain("collect");
            expect(released).toContain("revalidate");
          }),
        classifyFailure,
      );
      expect(active).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects context whose revalidation re-read a newer domain revision", () =>
    Effect.gen(function* () {
      const journaled = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const identity = { pluginId: "example/domain", domainId: "notes", scope };
      const domain: FeatureDomainImplementation = {
        declaration: {
          localId: "notes",
          stateVersion: 1,
          commands: [{ localId: "set", version: "1" }],
          events: [],
          tasks: [],
        },
        state: Schema.Struct({ text: Schema.String }),
        initialState: { text: "" },
        commands: [],
        events: [],
        tasks: [],
      };
      let readDomain: FeatureContextInvocation["Service"]["readDomainSnapshot"] = () =>
        Effect.die("Domain fixture has not been initialized.");
      const { coordinator, store, domains, sql } = yield* harness(
        [
          source({
            pluginId: identity.pluginId,
            readDomainSnapshot: (domainId) => readDomain(domainId),
            collect: () =>
              Effect.gen(function* () {
                const invocation = yield* FeatureContextInvocation;
                const snapshot = yield* invocation.readDomainSnapshot(identity.domainId);
                return [
                  {
                    ...item("derived", `Context derived from revision ${snapshot.revision}.`),
                    sourceRevision: String(snapshot.revision),
                  },
                ];
              }),
            // A plugin that re-reads during revalidation must not launder the revision it collected.
            revalidate: () =>
              Effect.gen(function* () {
                const invocation = yield* FeatureContextInvocation;
                yield* invocation.readDomainSnapshot(identity.domainId);
                return true;
              }),
          }),
        ],
        {
          wrapStore: (store) => ({
            ...store,
            begin: (request, plan) =>
              store.begin(request, plan).pipe(
                Effect.tap(() => Deferred.succeed(journaled, undefined)),
                Effect.tap(() => Deferred.await(resume)),
              ),
          }),
        },
      );
      readDomain = () => domains.snapshot(identity, domain).pipe(Effect.orDie);
      yield* domains.install(identity.pluginId, domain.declaration);
      const persist = (revision: number, text: string) =>
        sql.withTransaction(
          domains.persist(
            {
              ...identity,
              commandId: `set:${revision}`,
              commandName: "set",
              commandVersion: "1",
              fingerprint: `set:${revision}`,
              stateVersion: 1,
              expectedRevision: revision - 1,
              coreRevisions: [],
              logicalTime: "2026-11-30T00:00:00.000Z",
              eventIds: [],
              plan: { state: { text }, events: [], intents: [], jobs: [], result: null },
            },
            0,
          ),
        );
      yield* persist(1, "Original state.");
      const sent: string[] = [];
      const pending = yield* coordinator
        .deliver(
          input(),
          (context) =>
            Effect.sync(() => {
              sent.push(context);
            }),
          classifyFailure,
        )
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(journaled);
      yield* persist(2, "Changed state.");
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(pending);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure).toMatchObject({ reason: "stale" });
      expect(sent).toEqual([]);
      expect((yield* store.read(scope)).every((receipt) => receipt.status === "unsent")).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["required", "optional"] as const)(
    "fences a changed domain relation after %s context was collected",
    (policy) =>
      Effect.gen(function* () {
        const journaled = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const identity = { pluginId: "example/domain", domainId: "notes", scope };
        const domain: FeatureDomainImplementation = {
          declaration: {
            localId: "notes",
            stateVersion: 1,
            commands: [{ localId: "set", version: "1" }],
            events: [],
            tasks: [],
          },
          state: Schema.Struct({ text: Schema.String }),
          initialState: { text: "" },
          commands: [],
          events: [],
          tasks: [],
        };
        let readDomain: FeatureContextInvocation["Service"]["readDomainSnapshot"] = () =>
          Effect.die("Domain fixture has not been initialized.");
        const { coordinator, store, domains, sql } = yield* harness(
          [
            source({
              pluginId: identity.pluginId,
              policy,
              readDomainSnapshot: (domainId) => readDomain(domainId),
              collect: () =>
                Effect.gen(function* () {
                  const invocation = yield* FeatureContextInvocation;
                  const snapshot = yield* invocation.readDomainSnapshot(identity.domainId);
                  return [
                    {
                      ...item("related", "Context derived from the original relation."),
                      sourceRevision: String(snapshot.revision),
                    },
                  ];
                }),
              // The host must catch relation-only changes even if the plugin's check is insufficient.
              revalidate: () => Effect.succeed(true),
            }),
            source({
              pluginId: "example/healthy",
              items: [item("healthy", "Independent current context.")],
            }),
          ],
          {
            wrapStore: (store) => ({
              ...store,
              begin: (request, plan) =>
                store.begin(request, plan).pipe(
                  Effect.tap(() => Deferred.succeed(journaled, undefined)),
                  Effect.tap(() => Deferred.await(resume)),
                ),
            }),
          },
        );
        readDomain = () => domains.snapshot(identity, domain).pipe(Effect.orDie);
        yield* domains.install(identity.pluginId, domain.declaration);
        yield* sql.withTransaction(
          domains.persist(
            {
              ...identity,
              commandId: "set:1",
              commandName: "set",
              commandVersion: "1",
              fingerprint: "set:1",
              stateVersion: 1,
              expectedRevision: 0,
              coreRevisions: [],
              logicalTime: "2026-11-30T00:00:00.000Z",
              eventIds: [],
              plan: {
                state: { text: "Original relation." },
                events: [],
                intents: [
                  {
                    type: "relation.put",
                    localId: "related",
                    targetThreadId: ThreadId.make("thread:related"),
                  },
                ],
                jobs: [],
                result: null,
              },
            },
            0,
          ),
        );
        const sent: string[] = [];
        const pending = yield* coordinator
          .deliver(
            input(),
            (context) =>
              Effect.sync(() => {
                sent.push(context);
              }),
            classifyFailure,
          )
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(journaled);
        yield* sql`UPDATE plugin_domain_relations SET status = 'cancelled' WHERE plugin_id = ${identity.pluginId} AND domain_id = ${identity.domainId} AND thread_id = ${scope.threadId}`;
        yield* Deferred.succeed(resume, undefined);
        const result = yield* Fiber.join(pending);
        if (policy === "required") {
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) expect(result.failure).toMatchObject({ reason: "stale" });
          expect(sent).toEqual([]);
          expect((yield* store.read(scope)).every((receipt) => receipt.status === "unsent")).toBe(
            true,
          );
        } else {
          expect(Result.isSuccess(result)).toBe(true);
          expect(sent).toHaveLength(1);
          expect(sent[0]).not.toContain("original relation");
          expect(sent[0]).toContain("Independent current context.");
          expect(
            (yield* store.read(scope))
              .find((receipt) => receipt.status === "accepted")
              ?.plan.map((entry) => entry.pluginId),
          ).toEqual(["example/healthy"]);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "binds contributor reads and journal ownership to the host environment and persisted turn",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment:actual-host");
        const projectId = ProjectId.make("project:actual-turn");
        const threadId = ThreadId.make("thread:actual-turn");
        const expectedScope = { environmentId, projectId, threadId };
        const { coordinator, store } = yield* harness(
          [
            source({
              pluginId: "example/scoped",
              collect: (request) =>
                Effect.gen(function* () {
                  const invocation = yield* FeatureContextInvocation;
                  expect(request.scope).toEqual(expectedScope);
                  const { environmentId, projectId, threadId } = invocation.scope;
                  return [item("policy", `Policy for ${environmentId}/${projectId}/${threadId}.`)];
                }),
            }),
          ],
          { environmentId },
        );
        const owned = input();
        const sent = yield* coordinator.deliver(
          { ...owned, turn: { ...owned.turn, projectId, threadId } },
          Effect.succeed,
          classifyFailure,
        );
        expect(sent).toContain(
          "Policy for environment:actual-host/project:actual-turn/thread:actual-turn.",
        );
        expect((yield* store.read(expectedScope))[0]).toMatchObject({
          request: { scope: expectedScope },
          status: "accepted",
        });
      }).pipe(Effect.scoped),
  );
});

it.effect.each(["ready", "missing", "unloaded", "budget-exhausted"] as const)(
  "checks the selected policy when delivering context at provider start: %s",
  (change) =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      let exhausted = false;
      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: "context-provider-start" },
        ProviderAdapterRegistry.layerSingle(
          makeCapturingCodexAdapter(captured, { response: "ok", modelSelection }),
        ),
        {
          runEffectWorker: false,
          wrapProjectionStore: (store) => ({
            ...store,
            getThreadRecords: (id, fields, filter) =>
              store.getThreadRecords(id, fields, filter).pipe(
                Effect.map((records) => {
                  if (!exhausted || !("providerThreads" in records)) return records;
                  const providers = records.providerThreads;
                  if (!Array.isArray(providers)) return records;
                  return {
                    ...records,
                    providerThreads: providers.map((provider) => ({
                      ...provider,
                      contextUsage: { usedTokens: 31_500, maxTokens: 32_000 },
                    })),
                  };
                }),
              ),
          }),
        },
      ).pipe(Layer.provideMerge(Layer.merge(ContextRegistry.layer, ThreadPolicyRegistry.layer)));
      yield* Effect.gen(function* () {
        const registry = yield* ContextRegistry.ContextRegistry;
        const policies = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
        let live = true;
        const contribution = source({
          pluginId: "example/context",
          collect: () =>
            Effect.sync(() => {
              if (change === "unloaded") live = false;
              exhausted = change === "budget-exhausted";
              return [item("policy", "Use approved policy.")];
            }),
        });
        const declaration = {
          localId: "review",
          contractVersion: "1",
          configVersion: 1,
          routing: { type: "builtin", localId: "chat", contractVersion: "1" },
          continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
        } as const;
        const release = selectionFor([contribution]).plugins[0]!.release;
        yield* policies.configure({
          format: 1,
          plugins: [{ enabled: true, release: { ...release, threadKinds: [declaration] } }],
        });
        yield* policies.register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "policy-1",
          implementation: { declaration, config: Schema.Struct({}) },
          isCurrent: () => live,
        });
        yield* policies.finish;
        yield* registry.configure(selectionFor([contribution]));
        yield* registry.register(contribution);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:context-create"),
          projectId: scope.projectId,
          threadId: scope.threadId,
          title: "Check context",
          policySelection: {
            kind: {
              pluginId: release.pluginId,
              localId: declaration.localId,
              contractVersion: "1",
            },
            configVersion: 1,
            config: {},
          },
          modelSelection,
          createdBy: "user",
          creationSource: "web",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:context-send"),
          threadId: scope.threadId,
          messageId: MessageId.make("message:context-send"),
          createdBy: "user",
          creationSource: "web",
          text: "Review the source.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        if (change === "missing") live = false;
        yield* worker.drain();
        const turns = yield* Ref.get(captured);
        if (change === "budget-exhausted") expect(exhausted).toBe(true);
        if (change !== "ready") {
          expect(turns).toHaveLength(0);
          const projection = yield* orchestrator.getThreadProjection(scope.threadId);
          expect(projection.thread.policyBinding?.kind.localId).toBe("review");
          return;
        }
        expect(turns).toHaveLength(1);
        expect(turns[0]?.text).toContain("Use approved policy.");
        expect(turns[0]?.text).toContain("Review the source.");
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
);

it.effect.each(["ready", "retry", "pending-work", "inherited", "history-gap", "stale"] as const)(
  "preserves native conversation history through a plugin transition: %s",
  (mode) => {
    const thread = Thread.ref("context-transition");
    let proposals = 0;
    const story = Story.make({
      name: "context-transition",
      providers: {
        codex: { scriptEnsureThread: true, pendingBackgroundWork: mode === "pending-work" },
      },
      configureContext: (registry) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES ('project:context-transition', 'Project', '/project', '[]', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')`.pipe(
            Effect.orDie,
          );

          const contribution = source({
            pluginId: "example/summary",
            items: [],
            evidence: (scope) => ({
              ...unavailableEvidence("unavailable"),
              readWorkspace: Effect.gen(function* () {
                const [row] = yield* sql<{
                  sequence: number;
                }>`SELECT ${evidenceRevisionSql(sql, scope, "thread")} AS sequence`.pipe(
                  Effect.orDie,
                );
                const watermark = row!.sequence;
                return {
                  scope,
                  revision: evidenceRevision(
                    mode === "stale" && proposals === 0 ? watermark - 1 : watermark,
                    "thread",
                  ),
                  watermark,
                  projectTitle: "Project",
                  threadTitle: "Thread",
                  workspaceRoot: "/project",
                  cwd: "/project",
                  worktreePath: null,
                  branch: null,
                  projectDeleted: false,
                  threadDeleted: false,
                  projectArchived: false,
                  threadArchived: false,
                };
              }),
            }),

            transition: ({ coverage }) =>
              Effect.sync(() => {
                proposals++;
                if (mode === "stale" && proposals > 1) return { action: "continue" as const };
                return { action: "restart" as const, coverage, summary: "PRESERVED_SUMMARY" };
              }),
          });
          yield* registry
            .configure(selectionFor([contribution]))
            .pipe(Effect.andThen(registry.register(contribution)));
        }),
      wrapProjectionStore: (store) => ({
        ...store,
        getTurnStartContext: (id, runId) =>
          store.getTurnStartContext(id, runId).pipe(
            Effect.map((projection) => {
              if (projection.runs.length < 2) return projection;
              if (mode === "history-gap") return { ...projection, runs: projection.runs.slice(1) };
              if (mode === "inherited")
                return {
                  ...projection,
                  thread: {
                    ...projection.thread,
                    lineage: {
                      ...projection.thread.lineage,
                      parentThreadId: ThreadId.make("parent"),
                    },
                  },
                };
              return projection;
            }),
          ),
      }),
    });
    const replace = mode === "ready" || mode === "retry";
    return story(
      Story.when(Thread.create(thread), Thread.send(thread, "Original")),
      Story.call(Provider.ensureThread, { threadId: thread }),
      Story.succeed(Provider.ensureThread),
      Story.turnStarts(thread, "Original"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "Continue.")),
      ...(mode === "stale"
        ? [
            Story.projection(thread, ({ contextHandoffs, providerThreads }) => {
              expect(proposals).toBe(1);
              expect(contextHandoffs).toHaveLength(0);
              expect(providerThreads[0]?.status).not.toBe("error");
            }),
            Story.advance("1 second"),
          ]
        : []),
      ...(mode === "retry"
        ? [
            Story.call(Provider.ensureThread, { threadId: thread }),
            Story.fail(
              Provider.ensureThread,
              Provider.ensureThreadError(new Error("Temporary opening failure")),
            ),
            Story.projection(thread, ({ contextHandoffs, providerThreads }) => {
              expect(providerThreads[0]?.status).toBe("error");
              expect(contextHandoffs[0]?.summaryText).toBe("PRESERVED_SUMMARY");
            }),
            Story.advance("1 second"),
          ]
        : []),
      ...(replace
        ? [
            Story.call(Provider.ensureThread, { threadId: thread }),
            Story.succeed(Provider.ensureThread),
            Story.turnStarts(thread, /PRESERVED_SUMMARY/),
          ]
        : [Story.turnStarts(thread, "Continue.")]),
      Story.events(thread, (events) => {
        const handoffs = events.filter(
          (event) =>
            event.type === "context-handoff.updated" &&
            event.payload.sessionTransition &&
            !event.payload.delivery,
        );
        const abandoned = events.find(
          (event) => event.type === "provider-thread.updated" && event.payload.status === "error",
        );
        expect(proposals).toBe(mode === "stale" ? 2 : replace ? 1 : 0);
        expect(handoffs).toHaveLength(replace ? 1 : 0);
        if (replace) expect(events.indexOf(handoffs[0]!)).toBeLessThan(events.indexOf(abandoned!));
        else expect(abandoned).toBeUndefined();
      }),
    );
  },
);

it.effect.each(["user", "scheduled", "mcp"] as const)(
  "preserves the %s attempt and fences its uncertain prompt across recovery",
  (origin) =>
    Effect.gen(function* () {
      const { projectId, threadId } = scope;
      // Keep the journal across two fresh runtimes without sharing their registries or workers.
      const database = Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient);
      const contribution = source({ pluginId: "example/restart-context" });
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const received = yield* Deferred.make<{ attemptId: RunAttemptId; text: string }>();
      const replayed: RunAttemptId[] = [];
      const firstProvider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ attemptId, message }) =>
          Deferred.succeed(received, { attemptId, text: message.text }).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const reopenedProvider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ attemptId }) =>
          Effect.sync(() => {
            replayed.push(attemptId);
          }),
      });
      const context = ContextCoordinator.layer.pipe(
        Layer.provideMerge(Layer.merge(ContextRegistry.layer, ContextDeliveryStore.layer)),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(scope.environmentId),
          }),
        ),
        Layer.provide(database),
        Layer.provide(SecureRandom.layerWebCrypto),
      );
      const layerRuntime = (provider: typeof firstProvider) =>
        ProviderReplayHarness.layerWithRegistry({ name: "context-restart" }, provider.layer, {
          environmentId: scope.environmentId,
          databaseLayer: database,
          continueThreadsAfterServerUpdate: true,
          runEffectWorker: false,
        }).pipe(Layer.merge(context), Layer.fresh);
      const messageId = MessageId.make("message:context-restart");
      const sendCommandId = CommandId.make("send:context-restart");
      const text = "Review the source.";

      const original = yield* Effect.gen(function* () {
        const registry = yield* ContextRegistry.ContextRegistry;
        const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
        yield* registry.configure(selectionFor([contribution]));
        yield* registry.register(contribution);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:context-restart"),
          threadId,
          projectId,
          title: "Recover uncertain context",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: sendCommandId,
          threadId,
          messageId,
          text,
          attachments: [],
          createdBy: origin === "mcp" ? "agent" : "user",
          creationSource: origin === "mcp" ? "mcp" : "web",
          dispatchMode: { type: "start_immediately" },
          ...(origin === "scheduled"
            ? { scheduledTaskId: ScheduledTaskId.make("task:context-restart") }
            : {}),
        });
        const starting = yield* worker.drain().pipe(Effect.forkScoped);
        const offered = yield* Deferred.await(received);
        assert.include(offered.text, "Use approved policy.");
        assert.include(offered.text, text);
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(before.runs, 1);
        assert.equal(before.runs[0]!.status, "running");
        assert.equal(before.runs[0]!.activeAttemptId, offered.attemptId);
        assert.isEmpty(before.providerTurns);
        const receipts = yield* journal.read(scope);
        assert.lengthOf(receipts, 1);
        assert.equal(receipts[0]!.status, "uncertain");
        assert.equal(receipts[0]!.request.attemptId, offered.attemptId);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const originalStart = (yield* outbox.listByCommandId(sendCommandId)).find(
          (effect) => effect.request.type === "provider-turn.start",
        );
        assert.equal(originalStart?.status, "running");
        // Cut the worker after prompt dispatch, before the fixture publishes a provider turn.
        yield* Fiber.interrupt(starting);
        return { receipt: receipts[0]!, effectId: originalStart!.id };
      }).pipe(Effect.scoped, Effect.provide(layerRuntime(firstProvider)));

      yield* Effect.gen(function* () {
        const registry = yield* ContextRegistry.ContextRegistry;
        yield* registry.configure({ format: 1, plugins: [] });
        yield* registry.finish;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const journal = yield* ContextDeliveryStore.ContextDeliveryStore;
        const { runId, attemptId } = original.receipt.request;
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(before.runs[0]?.status, "running");
        assert.isEmpty(before.providerTurns);
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        yield* recovery.recover;
        assert.equal(Option.getOrThrow(yield* outbox.get(original.effectId)).status, "cancelled");
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(recovered.runs, 1);
        assert.deepInclude(recovered.runs[0]!, {
          id: runId,
          activeAttemptId: attemptId,
          userMessageId: messageId,
          ...(origin === "user" ? { status: "queued", queueHeld: true } : { status: "starting" }),
        });
        assert.deepEqual(
          recovered.attempts.map(({ id, status }) => ({ id, status })),
          [{ id: attemptId, status: "pending" }],
        );
        const resendId = CommandId.make(`command:restart-resend:${runId}`);
        const resends = yield* outbox.listByCommandId(resendId);
        assert.deepEqual(
          resends.map(({ request, status }) => ({ request, status })),
          origin === "user"
            ? []
            : [{ request: { type: "provider-turn.start", runId }, status: "pending" }],
        );
        const coordinator = yield* ContextCoordinator.ContextCoordinator;
        const { scope: _scope, ...turn } = original.receipt.request;
        const refusal = yield* coordinator
          .checkReplay({ ...turn, projectId, threadId })
          .pipe(Effect.flip);
        assert.deepInclude(refusal, { _tag: "ContextDeliveryError", reason: "uncertain" });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        assert.isEmpty(replayed);
        assert.deepEqual(
          (yield* outbox.listByCommandId(resendId)).map(({ status }) => status),
          origin === "user" ? [] : ["succeeded"],
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 1);
        assert.deepInclude(after.runs[0]!, {
          id: runId,
          activeAttemptId: attemptId,
          ...(origin === "user" ? { status: "queued", queueHeld: true } : { status: "failed" }),
        });
        assert.deepEqual(
          after.attempts.map(({ id }) => id),
          [attemptId],
        );
        assert.deepEqual(yield* journal.read(scope), [original.receipt]);
      }).pipe(Effect.provide(layerRuntime(reopenedProvider)));
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);
