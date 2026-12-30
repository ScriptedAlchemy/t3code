import { assert, it } from "effect-rstest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import { ReportUsage } from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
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
  "a call refused after reservation costs nothing but still blocks every attempt and route",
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
          (yield* Effect.flip(
            ledger.run(claim, route, beforeDispatch, () => fake.returns("reply")),
          )).code,
          "stale",
        );
        const [row] = yield* ledger.listForTask(claim.taskId, claim.commandId);
        assert.strictEqual(row?.outcome, "unknown");
        assert.isTrue(yield* ledger.nothingSent(claim));
        assert.isEmpty((yield* Dispatches.usageToday(yield* SqlClient.SqlClient)).plugins);
      }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);

      yield* Effect.gen(function* () {
        const ledger = yield* Dispatches.make;
        const changed = { instanceId: "other", model: "other", revision: "other" };
        const failed = yield* Effect.flip(
          ledger.run({ ...claim, attempt: 2 }, changed, Effect.void, () => fake.returns("wrong")),
        );
        assert.strictEqual(failed.code, "dispatch-already-claimed");
        assert.isFalse(failed.retryable);
        assert.strictEqual(yield* fake.calls, 0);
        assert.strictEqual(
          yield* ledger.run({ ...claim, commandId: "command-2" }, changed, Effect.void, () =>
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
      const pending = yield* Effect.forkChild(
        first.run(claim, route, Effect.void, () => fake.hangs),
      );
      yield* fake.entered;
      const refused = yield* Effect.flip(
        second.run(claim, route, Effect.void, () => fake.returns("wrong")),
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
    const pending = yield* Effect.forkChild(ledger.run(claim, route, Effect.void, () => provider));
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
        () => fake.returns("reply"),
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

it.effect("a call lost in a crash still counts and is never reported as unsent", () =>
  Effect.gen(function* () {
    const db = yield* makeScratchLedgerDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Dispatches.make;
      // The crash is a database whose last write was the reservation.
      yield* sql`CREATE TRIGGER lose_settlement BEFORE UPDATE OF outcome
        ON t3_feature_provider_dispatches BEGIN SELECT RAISE(ABORT, 'crashed'); END`;
      yield* Effect.flip(
        ledger.run(claim, route, Effect.void, (gate) => gate(Effect.fail(stale), Effect.void)),
      );
      assert.isFalse(yield* ledger.nothingSent(claim));
      const next = { ...claim, commandId: "command-2" };
      const refusal = yield* Effect.flip(
        ledger.run(next, route, Effect.void, () => Effect.succeed("reply")),
      );
      assert.strictEqual(refusal.code, "daily-limit");
    }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open));
  }).pipe(Effect.scoped, Effect.provide(layerSettings(1))),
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
        ledger.run(claim, route, deleteProject, () => fake.returns("reply")),
      );
      assert.strictEqual(refused.code, "stale");
      assert.lengthOf(yield* ledger.listForTask(claim.taskId, claim.commandId), 0);
      assert.strictEqual(yield* fake.calls, 0);
    }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(layerSettings())),
);

it.effect("a call whose reservation went with its project is not sent", () =>
  Effect.gen(function* () {
    const db = yield* makeScratchLedgerDatabase;
    const fake = yield* makeFakeProvider;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ledger = yield* Dispatches.make;
      const purge = sql`DELETE FROM t3_feature_provider_dispatches`.pipe(
        Effect.orDie,
        Effect.asVoid,
      );
      const refused = yield* Effect.flip(
        ledger.run(claim, route, Effect.void, (gate) =>
          gate(purge, Effect.void).pipe(Effect.andThen(fake.returns("reply"))),
        ),
      );
      assert.strictEqual(refused.code, "stale");
      assert.strictEqual(yield* fake.calls, 0);
    }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide(layerSettings())),
);

it.effect.each(["purged", "kept"] as const)(
  "a call recounted after midnight whose reservation was %s is not sent",
  (reservation) =>
    Effect.gen(function* () {
      const db = yield* makeScratchLedgerDatabase;
      const fake = yield* makeFakeProvider;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ledger = yield* Dispatches.make;
        const now = yield* DateTime.now;
        // The limit follows the machine's own day.
        const midnight = DateTime.startOf(
          DateTime.setZone(DateTime.add(now, { days: 1 }), DateTime.zoneMakeLocal()),
          "day",
        );
        yield* TestClock.setTime(DateTime.toEpochMillis(midnight) - 1_000);
        // Another call already used the new day's only call.
        const other = sql`INSERT INTO t3_feature_provider_dispatches (dispatch_id, task_id,
            command_id, attempt_count, plugin_id, domain_id, environment_id, project_id, thread_id,
            instance_id, model, route_revision, started_at, outcome)
          VALUES ('other', 'other', 'other', 1, ${claim.pluginId}, '', '', 'project-2', '', '', '',
            '', ${DateTime.formatIso(midnight)}, 'returned')`;
        let crossed = false;
        const recheck = Effect.suspend(() => {
          if (crossed) return Effect.void;
          crossed = true;
          return Effect.gen(function* () {
            yield* TestClock.setTime(DateTime.toEpochMillis(midnight) + 1_000);
            if (reservation === "purged") yield* sql`DELETE FROM t3_feature_provider_dispatches`;
            yield* other;
          }).pipe(Effect.orDie);
        });
        const refused = yield* Effect.flip(
          ledger.run(claim, route, Effect.void, (gate) =>
            gate(Effect.void, recheck).pipe(Effect.andThen(fake.returns("reply"))),
          ),
        );
        assert.strictEqual(refused.code, reservation === "purged" ? "stale" : "daily-limit");
        assert.strictEqual(yield* fake.calls, 0);
      }).pipe(Effect.provideServiceEffect(SqlClient.SqlClient, db.open), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(layerSettings(1))),
);

it.effect.each(["route", "instance", "claim", "pause", "interrupt"] as const)(
  "withdrawal during final route verification (%s) frees the budget but blocks replay",
  (change) =>
    Effect.gen(function* () {
      const db = yield* makeScratchLedgerDatabase;
      const sql = yield* db.open;
      const ledger = yield* Effect.provideService(Dispatches.make, SqlClient.SqlClient, sql);
      const settings = yield* ServerSettings.ServerSettingsService;
      const fake = yield* makeFakeProvider;
      const verifying = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let current = true;
      let sameInstance = true;
      const preflight = Effect.suspend(() => (current ? Effect.void : Effect.fail(stale)));
      const attempt = ledger.run(claim, route, preflight, (gate) =>
        gate(
          Effect.void,
          Effect.void,
          () => Deferred.succeed(verifying, undefined).pipe(Effect.andThen(Deferred.await(resume))),
          (live) => sameInstance && !Object.hasOwn(live.providerInstances, route.instanceId),
        ).pipe(Effect.andThen(fake.returns("reply"))),
      );
      const pending = yield* Effect.forkChild(Effect.flip(attempt));
      yield* Deferred.await(verifying);
      if (change === "interrupt") {
        yield* Fiber.interrupt(pending);
      } else {
        if (change === "claim") current = false;
        if (change === "instance") sameInstance = false;
        if (change === "pause") yield* settings.updateSettings({ pausePluginGeneration: true });
        if (change === "route") {
          yield* settings.updateSettings({
            providerInstances: {
              [route.instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
            },
          });
        }
        yield* Deferred.succeed(resume, undefined);
        const refusal = yield* Fiber.join(pending);
        assert.strictEqual(refusal.code, change === "pause" ? "background-off" : "stale");
      }
      assert.strictEqual(yield* fake.calls, 0);
      assert.isTrue(yield* ledger.nothingSent(claim));
      assert.isEmpty((yield* Dispatches.usageToday(sql)).plugins);
      current = true;
      yield* settings.updateSettings({ pausePluginGeneration: false });
      assert.strictEqual((yield* Effect.flip(attempt)).code, "dispatch-already-claimed");
    }).pipe(Effect.scoped, Effect.provide(layerSettings(1))),
);

it.effect("a reused transport gate cannot send twice or erase the first charge", () =>
  Effect.gen(function* () {
    const sql = yield* (yield* makeScratchLedgerDatabase).open;
    const ledger = yield* Effect.provideService(Dispatches.make, SqlClient.SqlClient, sql);
    const fake = yield* makeFakeProvider;
    const failure = yield* Effect.flip(
      ledger.run(claim, route, Effect.void, (gate) => {
        const send = gate(Effect.void, Effect.void).pipe(Effect.andThen(fake.returns("reply")));
        return send.pipe(Effect.andThen(send));
      }),
    );
    assert.strictEqual(failure.code, "dispatch-already-claimed");
    assert.strictEqual(yield* fake.calls, 1);
    assert.isFalse(yield* ledger.nothingSent(claim));
    assert.deepStrictEqual((yield* Dispatches.usageToday(sql)).plugins, [
      { pluginId: claim.pluginId, calls: 1, tokens: null },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerSettings(1))),
);

it.effect(
  "midnight during verification reconfirms the budget without repeating paid admission",
  () =>
    Effect.gen(function* () {
      const sql = yield* (yield* makeScratchLedgerDatabase).open;
      const ledger = yield* Effect.provideService(Dispatches.make, SqlClient.SqlClient, sql);
      const fake = yield* makeFakeProvider;
      let admissions = 0;
      let checks = 0;
      yield* ledger.run(claim, route, Effect.void, (gate) =>
        gate(
          Effect.sync(() => {
            admissions++;
          }),
          Effect.void,
          () => (++checks === 1 ? TestClock.adjust("1 day") : Effect.void),
        ).pipe(Effect.andThen(fake.returns("reply"))),
      );
      assert.strictEqual(admissions, 1);
      assert.strictEqual(checks, 2);
      assert.strictEqual(yield* fake.calls, 1);
      assert.deepStrictEqual((yield* Dispatches.usageToday(sql)).plugins, [
        { pluginId: claim.pluginId, calls: 1, tokens: null },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerSettings(1))),
);
