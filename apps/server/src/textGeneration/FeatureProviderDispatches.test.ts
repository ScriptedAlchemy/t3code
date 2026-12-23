import { assert, it } from "@effect/vitest";
import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as Dispatches from "./FeatureProviderDispatches.ts";
import {
  makeScratchLedgerDatabase,
  makeFakeProvider,
} from "./testing/FeatureDispatchLedger.fixture.ts";

const claim = {
  taskId: "task-1",
  commandId: "command-1",
  attempt: 1,
  pluginId: "test-plugin",
  domainId: "test-domain",
  scope: { environmentId: "environment-1", projectId: "project-1", threadId: "thread-1" },
};
const route = { instanceId: "provider-1", model: "model-1", revision: "revision-1" };
const layerSettings = (dailyCallLimit?: number) =>
  ServerSettings.ServerSettingsService.layerTest({
    pluginGeneration: {
      [claim.pluginId]: { enabled: true, ...(dailyCallLimit && { dailyCallLimit }) },
    },
  });
const stale = new FeatureGenerationError({ code: "stale", retryable: false });

it.effect(
  "reopening an unknown dispatch refuses every attempt and route for the same command",
  () =>
    Effect.gen(function* () {
      const db = yield* makeScratchLedgerDatabase;
      const fake = yield* makeFakeProvider;
      const preflights = yield* Ref.make(0);
      const beforeDispatch = Ref.updateAndGet(preflights, (count) => count + 1).pipe(
        Effect.flatMap((count) => (count === 1 ? Effect.void : Effect.fail(stale))),
      );
      yield* Effect.gen(function* () {
        const ledger = yield* Dispatches.make;
        assert.strictEqual(
          (yield* Effect.flip(ledger.run(claim, route, beforeDispatch, fake.returns("reply"))))
            .code,
          "stale",
        );
        const [row] = yield* ledger.listForTask(claim.taskId, claim.commandId);
        assert.strictEqual(row?.outcome, "unknown");
        assert.isNull(row?.finished_at);
      }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);

      yield* Effect.gen(function* () {
        const ledger = yield* Dispatches.make;
        const changed = { instanceId: "other", model: "other", revision: "other" };
        const failed = yield* Effect.flip(
          ledger.run({ ...claim, attempt: 2 }, changed, Effect.void, fake.returns("wrong")),
        );
        assert.strictEqual(failed.code, "dispatch-already-claimed");
        assert.isFalse(failed.retryable);
        assert.strictEqual(yield* fake.calls, 0);
        assert.strictEqual(
          yield* ledger.run(
            { ...claim, commandId: "command-2" },
            changed,
            Effect.void,
            fake.returns("next"),
          ),
          "next",
        );
        assert.strictEqual(yield* fake.calls, 1);
      }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(layerSettings())),
);

it.effect(
  "a second SQLite client cannot dispatch when the first is awaiting a provider response",
  () =>
    Effect.gen(function* () {
      const db = yield* makeScratchLedgerDatabase;
      const fake = yield* makeFakeProvider;
      const first = yield* Effect.provideServiceEffect(
        Dispatches.make,
        SqlClient.SqlClient,
        db.open,
      );
      const second = yield* Effect.provideServiceEffect(
        Dispatches.make,
        SqlClient.SqlClient,
        db.open,
      );
      const pending = yield* Effect.forkChild(first.run(claim, route, Effect.void, fake.hangs));
      yield* fake.entered;
      const refused = yield* Effect.flip(
        second.run(claim, route, Effect.void, fake.returns("wrong")),
      );
      assert.strictEqual(refused.code, "dispatch-already-claimed");
      yield* Fiber.interrupt(pending);
      const [row] = yield* second.listForTask(claim.taskId, claim.commandId);
      assert.strictEqual(row?.outcome, "interrupted");
      assert.isNotNull(row?.finished_at);
      assert.strictEqual(yield* fake.calls, 1);
    }).pipe(Effect.scoped, Effect.provide(layerSettings())),
);

it.effect("keeps provider-reported usage when the response is interrupted", () =>
  Effect.gen(function* () {
    const db = yield* makeScratchLedgerDatabase;
    const ledger = yield* Effect.provideServiceEffect(
      Dispatches.make,
      SqlClient.SqlClient,
      db.open,
    );
    const recorded = yield* Deferred.make<void>();
    const usage = {
      usageScope: "main_agent",
      usageStatus: "complete",
      hasSubagents: false,
      inputTokens: 12,
      outputTokens: 5,
    } as const;
    const provider = Effect.gen(function* () {
      const report = yield* ReportUsage;
      yield* report(usage);
      yield* Deferred.succeed(recorded, undefined);
      return yield* Effect.never;
    });
    const pending = yield* Effect.forkChild(ledger.run(claim, route, Effect.void, provider));
    yield* Deferred.await(recorded);
    yield* Fiber.interrupt(pending);
    const [row] = yield* ledger.listForTask(claim.taskId, claim.commandId);
    assert.strictEqual(row?.outcome, "interrupted");
    assert.deepStrictEqual(row?.usage_json, usage);
  }).pipe(Effect.scoped, Effect.provide(layerSettings())),
);

it.effect("concurrent calls from two clients share one daily limit that resets the next day", () =>
  Effect.gen(function* () {
    const db = yield* makeScratchLedgerDatabase;
    const fake = yield* makeFakeProvider;
    const clients = yield* Effect.all([db.open, db.open]);
    const ledgers = yield* Effect.forEach(clients, (sql) =>
      Effect.provideService(Dispatches.make, SqlClient.SqlClient, sql),
    );
    const call = (index: number, pluginId = claim.pluginId) =>
      ledgers[index % 2]!.run(
        { ...claim, pluginId, commandId: `command-${pluginId}-${index}` },
        route,
        Effect.void,
        fake.returns("reply"),
      );
    const results = yield* Effect.forEach(
      Array.from({ length: 8 }, (_, index) => index),
      (index) => Effect.result(call(index)),
      { concurrency: "unbounded" },
    );
    assert.strictEqual(yield* fake.calls, 3);
    assert.deepStrictEqual(
      results.flatMap((result) => (Result.isFailure(result) ? [result.failure.code] : [])),
      Array.from({ length: 5 }, () => "daily-limit" as const),
    );
    assert.deepStrictEqual(yield* Dispatches.usageToday(clients[0]!), {
      plugins: [{ pluginId: claim.pluginId, calls: 3, tokens: null }],
    });

    yield* TestClock.adjust("1 day");
    assert.deepStrictEqual(yield* Dispatches.usageToday(clients[0]!), { plugins: [] });
    yield* call(9);
    assert.strictEqual(yield* fake.calls, 4);
  }).pipe(Effect.scoped, Effect.provide(layerSettings(3))),
);

it.effect("a two-step answer never spends the last call on its first step", () =>
  Effect.gen(function* () {
    const db = yield* makeScratchLedgerDatabase;
    const fake = yield* makeFakeProvider;
    yield* Effect.gen(function* () {
      const ledger = yield* Dispatches.make;
      const call = (commandId: string, step?: Dispatches.DispatchStep) =>
        ledger.run({ ...claim, commandId }, route, Effect.void, fake.returns("reply"), step);
      yield* call("two-step", "workspace-file-selection");
      yield* call("two-step");
      const refusal = yield* Effect.flip(call("next", "workspace-file-selection"));
      assert.strictEqual(refusal.code, "daily-limit");
      yield* call("next");
      assert.strictEqual(yield* fake.calls, 3);
    }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open));
  }).pipe(Effect.scoped, Effect.provide(layerSettings(3))),
);

it.effect("a project deleted after the preflight gets no dispatch", () =>
  Effect.gen(function* () {
    const db = yield* makeScratchLedgerDatabase;
    const fake = yield* makeFakeProvider;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Dispatches.make;
      const deleteProject = sql`INSERT INTO projection_projects
        VALUES (${claim.scope.projectId}, '2026-12-01T00:00:00.000Z')
        ON CONFLICT DO NOTHING`.pipe(Effect.orDie, Effect.asVoid);
      const refused = yield* Effect.flip(
        ledger.run(claim, route, deleteProject, fake.returns("reply")),
      );
      assert.strictEqual(refused.code, "stale");
      assert.lengthOf(yield* ledger.listForTask(claim.taskId, claim.commandId), 0);
      assert.strictEqual(yield* fake.calls, 0);
    }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(layerSettings())),
);
