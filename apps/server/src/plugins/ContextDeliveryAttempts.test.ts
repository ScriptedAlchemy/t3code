import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";

// Contract depth for attempt retry chains, interleaved runs, settle races and restart.
// Every case runs against a fully migrated SQLite schema (the projection ownership tables
// are part of the attribution path) and exercises only the public store API.
const scope: PluginOperationScope = {
  environmentId: EnvironmentId.make("environment:attempts"),
  projectId: ProjectId.make("project:attempts"),
  threadId: ThreadId.make("thread:attempts"),
};

const pluginId = "example/context";

const memoryLayer = ContextDeliveryStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const fileLayer = (filename: string) =>
  ContextDeliveryStore.layer.pipe(
    Layer.provideMerge(
      Layer.provideMerge(
        Layer.effectDiscard(runMigrations()),
        NodeSqliteClient.layer({ filename }),
      ),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

interface RequestOptions {
  readonly run?: string;
  readonly attempt: string;
  readonly message?: string;
  readonly phase?: FeatureContextRequest["phase"];
  readonly providerThread?: string;
}

const request = ({
  run = "chain",
  attempt,
  message = "chain",
  phase = "start",
  providerThread = "provider-thread:attempts",
}: RequestOptions): FeatureContextRequest => ({
  scope,
  runId: RunId.make(`run:${run}`),
  attemptId: RunAttemptId.make(`attempt:${attempt}`),
  messageId: MessageId.make(`message:${message}`),
  providerThreadId: ProviderThreadId.make(providerThread),
  phase,
  text: "Use the approved context.",
});

const plan = (
  sourceRevision = "revision:1",
): ReadonlyArray<ContextDeliveryStore.ContextPlanEntry> => [
  {
    pluginId,
    releaseId: "context-v1",
    generation: "activation:1",
    contributorId: "instructions",
    contributorVersion: 1,
    items: [
      {
        localId: "policy",
        sourceId: "source:policy",
        sourceRevision,
        text: "Keep the selected policy revision.",
      },
    ],
  },
];

const assertAttribution = (
  receipt: {
    readonly runId: unknown;
    readonly attemptId: unknown;
    readonly messageId: unknown;
    readonly phase: unknown;
  },
  expected: FeatureContextRequest,
) => {
  expect(receipt.runId).toBe(expected.runId);
  expect(receipt.attemptId).toBe(expected.attemptId);
  expect(receipt.messageId).toBe(expected.messageId);
  expect(receipt.phase).toBe(expected.phase);
};

describe("context delivery attempt chains", () => {
  it.effect("keeps each retry attempt on its own delivery and replays only finished outcomes", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const expectedRequest = new Map<string, FeatureContextRequest>();
      const track = (id: string, req: FeatureContextRequest) => {
        expectedRequest.set(id, req);
        return id;
      };

      const attempt1 = yield* projectContextTurn(request({ attempt: "one" }));
      expect(yield* store.hasPrior(attempt1)).toBe(false);
      const delivery1 = track(yield* store.begin(attempt1, plan()), attempt1);
      expect(yield* store.hasPrior(attempt1)).toBe(true);
      yield* store.settle(delivery1, "unsent");

      const attempt2 = yield* projectContextTurn(request({ attempt: "two" }));
      expect(yield* store.hasPrior(attempt2)).toBe(false);
      const delivery2 = track(yield* store.begin(attempt2, plan("revision:2")), attempt2);
      expect(delivery2).not.toBe(delivery1);
      expect(yield* store.hasPrior(attempt2)).toBe(true);
      yield* store.settle(delivery2, "accepted");

      const attempt3 = yield* projectContextTurn(request({ attempt: "three" }));
      expect(yield* store.hasPrior(attempt3)).toBe(false);
      const delivery3 = track(yield* store.begin(attempt3, plan("revision:3")), attempt3);
      expect(delivery3).not.toBe(delivery1);
      expect(delivery3).not.toBe(delivery2);
      expect(yield* store.hasPrior(attempt3)).toBe(true);

      const other = yield* projectContextTurn(request({ run: "other", attempt: "other" }));
      expect(yield* store.hasPrior(other)).toBe(false);
      expect(yield* Effect.flip(store.hasPrior({ ...attempt1, runId: other.runId }))).toMatchObject(
        {
          reason: "invalid-query",
        },
      );

      // Attempt 2 was accepted: neither a replay check nor a second begin may admit it.
      expect(yield* Effect.flip(store.assertReplayable(attempt2))).toMatchObject({
        reason: "already-delivered",
      });
      expect(yield* Effect.flip(store.begin(attempt2, plan()))).toMatchObject({
        reason: "already-delivered",
      });

      // Attempt 3 is still pending: replay is uncertain and must not reserve another row.
      expect(yield* Effect.flip(store.assertReplayable(attempt3))).toMatchObject({
        reason: "uncertain",
      });
      expect(yield* Effect.flip(store.begin(attempt3, plan()))).toMatchObject({
        reason: "uncertain",
      });
      let rows = yield* store.read(scope);
      expect(rows.map((row) => row.deliveryId).sort()).toEqual(
        [delivery1, delivery2, delivery3].sort(),
      );

      // An unsent attempt is replayable: the check passes and begin mints a fresh delivery.
      yield* store.assertReplayable(attempt1);
      const delivery4 = track(yield* store.begin(attempt1, plan("revision:4")), attempt1);
      expect(delivery4).not.toBe(delivery1);
      rows = yield* store.read(scope);
      expect(rows).toHaveLength(4);

      // Attempt 3 never inherited attempt 2's accepted status.
      expect(rows.find((row) => row.deliveryId === delivery3)).toMatchObject({
        status: "uncertain",
      });
      expect(rows.find((row) => row.deliveryId === delivery2)).toMatchObject({
        status: "accepted",
      });
      expect(rows.find((row) => row.deliveryId === delivery1)).toMatchObject({
        status: "unsent",
      });

      // Every read receipt carries exactly its own attempt attribution.
      for (const row of rows) assertAttribution(row.request, expectedRequest.get(row.deliveryId)!);

      const queryPage = yield* store.query(scope, pluginId, {});
      const observationPage = yield* store.observations(scope, pluginId, {});
      for (const item of queryPage.items)
        assertAttribution(item.receipt, expectedRequest.get(item.receipt.deliveryId)!);
      for (const item of observationPage.items)
        assertAttribution(item.receipt, expectedRequest.get(item.receipt.deliveryId)!);

      // The accepted attempt's receipts name attempt two, never attempt one or three.
      expect(
        queryPage.items
          .filter((item) => item.receipt.deliveryId === delivery2)
          .map((item) => [
            item.receipt.runId,
            item.receipt.attemptId,
            item.receipt.messageId,
            item.receipt.phase,
          ]),
      ).toEqual([["run:chain", "attempt:two", "message:chain", "start"]]);

      // Attempt one's first delivery journaled pending (read as uncertain) then unsent;
      // the retry delivery for the same attempt journals only its pending observation.
      const historyFor = (id: string) =>
        observationPage.items
          .filter((item) => item.receipt.deliveryId === id)
          .map((item) => [item.receipt.attemptId, item.receipt.status]);
      expect(historyFor(delivery1)).toEqual([
        ["attempt:one", "uncertain"],
        ["attempt:one", "unsent"],
      ]);
      expect(historyFor(delivery4)).toEqual([["attempt:one", "uncertain"]]);
      expect(historyFor(delivery2)).toEqual([
        ["attempt:two", "uncertain"],
        ["attempt:two", "accepted"],
      ]);
      expect(historyFor(delivery3)).toEqual([["attempt:three", "uncertain"]]);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("isolates status and receipts across interleaved runs and phases", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const expectedRequest = new Map<string, FeatureContextRequest>();
      const track = (id: string, req: FeatureContextRequest) => {
        expectedRequest.set(id, req);
        return id;
      };

      const aStart = request({ run: "interleave-a", attempt: "a-start", message: "message-a" });
      const bStart = request({ run: "interleave-b", attempt: "b-start", message: "message-b" });
      const aSteer = request({
        run: "interleave-a",
        attempt: "a-steer",
        message: "message-a",
        phase: "steer",
      });
      const bSteer = request({
        run: "interleave-b",
        attempt: "b-steer",
        message: "message-b",
        phase: "steer",
      });

      for (const turn of [aStart, bStart, aSteer, bSteer]) yield* projectContextTurn(turn);
      const dAStart = track(yield* store.begin(aStart, plan("revision:a-start")), aStart);
      const dBStart = track(yield* store.begin(bStart, plan("revision:b-start")), bStart);
      // Both runs are pending; settling A must not touch B.
      yield* store.settle(dAStart, "accepted");
      expect((yield* store.read(scope)).find((row) => row.deliveryId === dBStart)).toMatchObject({
        status: "uncertain",
      });
      yield* store.settle(dBStart, "unsent");
      expect((yield* store.read(scope)).find((row) => row.deliveryId === dAStart)).toMatchObject({
        status: "accepted",
      });

      const dASteer = track(yield* store.begin(aSteer, plan("revision:a-steer")), aSteer);
      const dBSteer = track(yield* store.begin(bSteer, plan("revision:b-steer")), bSteer);
      yield* store.settle(dBSteer, "accepted");
      expect((yield* store.read(scope)).find((row) => row.deliveryId === dASteer)).toMatchObject({
        status: "uncertain",
      });
      yield* store.settle(dASteer, "unsent");

      const rows = yield* store.read(scope);
      const statusById = new Map(rows.map((row) => [row.deliveryId, row.status]));
      for (const [id, status] of [
        [dAStart, "accepted"],
        [dBStart, "unsent"],
        [dASteer, "unsent"],
        [dBSteer, "accepted"],
      ] as const)
        expect(statusById.get(id)).toBe(status);
      for (const row of rows) assertAttribution(row.request, expectedRequest.get(row.deliveryId)!);

      const queryA = yield* store.query(scope, pluginId, { messageId: aStart.messageId });
      const queryB = yield* store.query(scope, pluginId, { messageId: bStart.messageId });
      expect(queryA.items.map((item) => item.receipt.deliveryId).sort()).toEqual(
        [dAStart, dASteer].sort(),
      );
      expect(queryB.items.map((item) => item.receipt.deliveryId).sort()).toEqual(
        [dBStart, dBSteer].sort(),
      );
      for (const item of [...queryA.items, ...queryB.items]) {
        assertAttribution(item.receipt, expectedRequest.get(item.receipt.deliveryId)!);
      }
      expect(queryA.items.every((item) => item.receipt.runId === "run:interleave-a")).toBe(true);
      expect(queryB.items.every((item) => item.receipt.runId === "run:interleave-b")).toBe(true);
      expect(queryA.items.every((item) => item.receipt.messageId === "message:message-a")).toBe(
        true,
      );
      expect(queryB.items.every((item) => item.receipt.messageId === "message:message-b")).toBe(
        true,
      );
      expect(queryA.items.map((item) => item.receipt.phase).sort()).toEqual(["start", "steer"]);

      const observations = yield* store.observations(scope, pluginId, {});
      expect(observations.items).toHaveLength(8);
      for (const item of observations.items)
        assertAttribution(item.receipt, expectedRequest.get(item.receipt.deliveryId)!);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("resolves a conflicting parallel settle race to exactly one terminal outcome", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const deliveryId = yield* store.begin(
        yield* projectContextTurn(request({ attempt: "race" })),
        plan(),
      );

      const outcomes = yield* Effect.all(
        [
          store.settle(deliveryId, "accepted").pipe(Effect.result),
          store.settle(deliveryId, "unsent").pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );

      expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
      const failures = outcomes.filter(Result.isFailure);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.failure).toMatchObject({ _tag: "ContextDeliveryError" });

      // The winner is whichever status its own result carried; the read must agree.
      const acceptedWon = Result.isSuccess(outcomes[0]!);
      const winnerStatus = acceptedWon ? "accepted" : "unsent";
      expect((yield* store.read(scope)).find((row) => row.deliveryId === deliveryId)).toMatchObject(
        {
          status: winnerStatus,
        },
      );

      const items = (yield* store.observations(scope, pluginId, {})).items.filter(
        (item) => item.receipt.deliveryId === deliveryId,
      );
      expect(items).toHaveLength(2);
      expect(items[0]!.receipt.status).toBe("uncertain");
      expect(items[1]!.receipt.status).toBe(winnerStatus);
      expect(items.filter((item) => item.receipt.status !== "uncertain")).toHaveLength(1);

      const page = yield* store.query(scope, pluginId, {});
      expect(page.items).toMatchObject([{ receipt: { deliveryId, status: winnerStatus } }]);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("both parallel identical settles succeed and append one terminal observation", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;
      const deliveryId = yield* store.begin(
        yield* projectContextTurn(request({ attempt: "same-status" })),
        plan(),
      );

      const outcomes = yield* Effect.all(
        [
          store.settle(deliveryId, "accepted").pipe(Effect.result),
          store.settle(deliveryId, "accepted").pipe(Effect.result),
        ],
        { concurrency: "unbounded" },
      );
      expect(outcomes.every(Result.isSuccess)).toBe(true);

      expect((yield* store.read(scope)).find((row) => row.deliveryId === deliveryId)).toMatchObject(
        {
          status: "accepted",
        },
      );
      const items = (yield* store.observations(scope, pluginId, {})).items.filter(
        (item) => item.receipt.deliveryId === deliveryId,
      );
      expect(items).toHaveLength(2);
      expect(items.map((item) => item.receipt.status)).toEqual(["uncertain", "accepted"]);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("rejects unknown ids and contradicting settles without moving history", () =>
    Effect.gen(function* () {
      const store = yield* ContextDeliveryStore.ContextDeliveryStore;

      expect(yield* Effect.flip(store.settle("delivery:does-not-exist", "accepted"))).toMatchObject(
        {
          _tag: "ContextDeliveryError",
          reason: "stale",
        },
      );

      const deliveryId = yield* store.begin(
        yield* projectContextTurn(request({ attempt: "conflict" })),
        plan(),
      );
      yield* store.settle(deliveryId, "unsent");
      const before = yield* store.observations(scope, pluginId, {});

      const error = yield* Effect.flip(store.settle(deliveryId, "accepted"));
      expect(error).toMatchObject({ _tag: "ContextDeliveryError" });
      expect(error.reason).toBe("uncertain");

      expect((yield* store.read(scope)).find((row) => row.deliveryId === deliveryId)).toMatchObject(
        {
          status: "unsent",
        },
      );
      const after = yield* store.observations(scope, pluginId, {});
      expect(after.items).toEqual(before.items);
      expect(after.watermark).toBe(before.watermark);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("preserves attribution, uncertainty and replay on reopening a migrated file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "context-attempts-restart-" });
      const filename = path.join(directory, "attempts.sqlite");

      const pendingRequest = request({ run: "restart", attempt: "pending", message: "restart" });
      const unsentRequest = request({ run: "restart-chain", attempt: "one", message: "chain" });
      const acceptedRequest = request({
        run: "restart-chain",
        attempt: "two",
        message: "chain",
      });
      const nextRequest = request({ run: "restart-chain", attempt: "three", message: "chain" });

      const persisted = yield* Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        for (const turn of [pendingRequest, unsentRequest, acceptedRequest])
          yield* projectContextTurn(turn);
        const pendingId = yield* store.begin(pendingRequest, plan("revision:pending"));
        const unsentId = yield* store.begin(unsentRequest, plan("revision:unsent"));
        const acceptedId = yield* store.begin(acceptedRequest, plan("revision:accepted"));
        yield* store.settle(unsentId, "unsent");
        yield* store.settle(acceptedId, "accepted");
        return { pendingId, unsentId, acceptedId };
      }).pipe(Effect.provide(fileLayer(filename)), Effect.scoped);

      yield* Effect.gen(function* () {
        const store = yield* ContextDeliveryStore.ContextDeliveryStore;
        const rows = yield* store.read(scope);
        const expectedById = new Map<string, FeatureContextRequest>([
          [persisted.pendingId, pendingRequest],
          [persisted.unsentId, unsentRequest],
          [persisted.acceptedId, acceptedRequest],
        ]);

        for (const row of rows) {
          assertAttribution(row.request, expectedById.get(row.deliveryId)!);
        }
        expect(rows.find((row) => row.deliveryId === persisted.pendingId)).toMatchObject({
          status: "uncertain",
          plan: [{ items: [{ sourceRevision: "revision:pending" }] }],
        });
        expect(rows.find((row) => row.deliveryId === persisted.unsentId)).toMatchObject({
          status: "unsent",
        });
        expect(rows.find((row) => row.deliveryId === persisted.acceptedId)).toMatchObject({
          status: "accepted",
        });

        // The pending delivery settles once after restart; a different late settle is refused.
        yield* store.settle(persisted.pendingId, "accepted");
        expect(yield* Effect.flip(store.settle(persisted.pendingId, "unsent"))).toMatchObject({
          reason: "already-delivered",
        });
        expect(
          (yield* store.read(scope)).find((row) => row.deliveryId === persisted.pendingId),
        ).toMatchObject({ status: "accepted" });

        // Accepted attempts still refuse replay across the reopen.
        expect(yield* Effect.flip(store.assertReplayable(acceptedRequest))).toMatchObject({
          reason: "already-delivered",
        });
        expect(yield* Effect.flip(store.begin(acceptedRequest, plan()))).toMatchObject({
          reason: "already-delivered",
        });
        // The unsent attempt remains replayable after restart.
        yield* store.assertReplayable(unsentRequest);

        // A fresh attempt of the same run/message still receives a brand-new delivery.
        const nextId = yield* store.begin(
          yield* projectContextTurn(nextRequest),
          plan("revision:three"),
        );
        expect(nextId).not.toBe(persisted.acceptedId);
        expect(nextId).not.toBe(persisted.unsentId);
        expect(nextId).not.toBe(persisted.pendingId);
        expect((yield* store.read(scope)).find((row) => row.deliveryId === nextId)).toMatchObject({
          status: "uncertain",
          request: nextRequest,
        });
        expectedById.set(nextId, nextRequest);

        const observations = yield* store.observations(scope, pluginId, {});
        for (const item of observations.items)
          assertAttribution(item.receipt, expectedById.get(item.receipt.deliveryId)!);
        const pendingReceipts = observations.items.filter(
          (item) => item.receipt.deliveryId === persisted.pendingId,
        );
        expect(pendingReceipts.map((item) => item.receipt.status)).toEqual([
          "uncertain",
          "accepted",
        ]);
      }).pipe(Effect.provide(fileLayer(filename)), Effect.scoped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
