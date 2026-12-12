import * as NodeAssert from "node:assert/strict";

import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import {
  ConformanceDeliveryFault,
  DELIVERY_FAULT_JOURNAL,
  LOST_START_ACK,
} from "@t3tools/provider-fixture/conformance-faults";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  readFeatureProviderDeliverySmokeEvidence,
  readFeatureProviderDeliveryWorkState,
} from "./featureProviderDeliverySmokeEvidence.ts";
import { acquireSmokeClient, readFeatureSmokeEnvironmentId } from "./packagedSmokeClient.ts";

class FeatureProviderDeliverySmokeError extends Schema.TaggedError<FeatureProviderDeliverySmokeError>()(
  "FeatureProviderDeliverySmokeError",
  { stage: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return `Packaged provider delivery check failed during ${this.stage}.`;
  }
}

const decodeFault = Schema.decodeUnknownEffect(Schema.fromJsonString(ConformanceDeliveryFault));
const check = (stage: string, assertion: () => void) =>
  Effect.try({
    try: assertion,
    catch: (cause) => new FeatureProviderDeliverySmokeError({ stage, cause }),
  });

export const checkFeatureProviderDeliverySmoke = Effect.fn("FeatureProviderDeliverySmoke.check")(
  function* (options: {
    readonly t3Home: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const threadId = ThreadId.make("packaged-composition-uncertain-delivery");
    const messageId = MessageId.make(`${threadId}:message`);
    const rawText = `Preserve this user request after acknowledgement loss. ${LOST_START_ACK}`;
    const command = {
      type: "message.dispatch",
      commandId: CommandId.make(`${threadId}:send`),
      threadId,
      messageId,
      createdBy: "user",
      creationSource: "web",
      text: rawText,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    } as const satisfies OrchestrationV2Command;

    const initial = yield* Effect.gen(function* () {
      const client = yield* acquireSmokeClient(options.t3Home, "provider-delivery-first");
      const environmentId = yield* readFeatureSmokeEnvironmentId(options.t3Home);
      yield* check("initial environment", () => {
        NodeAssert.equal(environmentId, options.environmentId);
      });
      yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: options.projectId,
        createdBy: "user",
        creationSource: "web",
        title: "Composition delivery uncertainty",
        titleRenamed: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make("federation_fixture_work"),
          model: "saved-model",
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        policySelection: BUILTIN_CHAT_POLICY_BINDING,
      });
      const receipt = yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
      const terminal = yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
        threadId,
      }).pipe(
        Stream.mapEffect((item) =>
          item.kind === "snapshot"
            ? Effect.succeed(item.projection)
            : client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId }),
        ),
        // Checkpoint capture updates the failed run asynchronously. Compare replay against that final state.
        Stream.filter((projection) =>
          projection.runs.some(
            (run) =>
              run.userMessageId === messageId &&
              run.status === "failed" &&
              run.checkpointId !== null,
          ),
        ),
        Stream.runHead,
        Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.succeedNone }),
        Effect.flatMap((value) =>
          Effect.fromOption(
            value,
            () => new FeatureProviderDeliverySmokeError({ stage: "failed run checkpoint" }),
          ),
        ),
      );
      return { receipt, terminal };
    }).pipe(Effect.scoped);

    // Projection finalization precedes outbox settlement; wait on database writes, not a timer.
    yield* Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const changes = yield* Queue.unbounded<void>();
      const watching = yield* fs
        .watch(path.join(options.t3Home, "userdata"), {
          onReady: () => Deferred.doneUnsafe(ready, Exit.void),
        })
        .pipe(
          Stream.runForEach(() => Queue.offer(changes, undefined)),
          Effect.andThen(
            Effect.fail(new FeatureProviderDeliverySmokeError({ stage: "database watch ended" })),
          ),
          Effect.forkScoped,
        );
      yield* Effect.gen(function* () {
        yield* Deferred.await(ready);
        yield* Queue.offer(changes, undefined);
        while (true) {
          yield* Queue.take(changes);
          const effects = yield* Effect.try({
            try: () =>
              readFeatureProviderDeliveryWorkState(
                path.join(options.t3Home, "userdata/statev2.sqlite"),
                threadId,
              ),
            catch: (cause) =>
              new FeatureProviderDeliverySmokeError({ stage: "outbox settlement", cause }),
          });
          if (
            effects.length === 1 &&
            effects[0]?.lease_owner === null &&
            typeof effects[0]?.completed_at === "string" &&
            ["succeeded", "failed", "cancelled"].includes(String(effects[0]?.status))
          )
            return;
        }
      }).pipe(Effect.raceFirst(Fiber.join(watching)), Effect.timeout("60 seconds"));
    }).pipe(Effect.scoped);

    const readJournal = Effect.fn("FeatureProviderDeliverySmoke.readJournal")(function* () {
      const text = yield* fs.readFileString(
        path.join(options.t3Home, "userdata", DELIVERY_FAULT_JOURNAL),
      );
      const records = yield* Effect.forEach(text.split("\n").filter(Boolean), (line) =>
        decodeFault(line),
      );
      return records.filter((record) => record.threadId === threadId);
    });
    const before = yield* readJournal();
    const consumed = before.find((record) => record.stage === "accepted");
    if (consumed?.providerTurnId === undefined)
      return yield* new FeatureProviderDeliverySmokeError({
        stage: "native acceptance checkpoint",
      });
    yield* check("one consumed input without provider acknowledgement", () => {
      NodeAssert.deepStrictEqual(
        before.map(({ stage }) => stage),
        ["attempted", "accepted"],
      );
      const { providerTurnId: _providerTurnId, ...acceptedInput } = consumed;
      NodeAssert.deepStrictEqual(acceptedInput, { ...before[0], stage: "accepted" });
      NodeAssert.equal(consumed.messageId, messageId);
      NodeAssert.equal(consumed.instanceId, "federation_fixture_work");
      NodeAssert.equal(initial.terminal.runs.length, 1);
      NodeAssert.equal(initial.terminal.runs[0]?.id, consumed.runId);
      NodeAssert.equal(initial.terminal.runs[0]?.activeAttemptId, consumed.attemptId);
      NodeAssert.deepStrictEqual(
        initial.terminal.messages.map(({ id, role, text }) => ({ id, role, text })),
        [{ id: messageId, role: "user", text: rawText }],
      );
      NodeAssert.equal(initial.terminal.providerTurns.length, 0);
    });
    const durable = Effect.try({
      try: () =>
        readFeatureProviderDeliverySmokeEvidence(
          path.join(options.t3Home, "userdata/statev2.sqlite"),
          {
            environmentId: options.environmentId,
            projectId: options.projectId,
            threadId,
            commandId: command.commandId,
            sequence: initial.receipt.sequence,
            rawText,
            consumed,
          },
        ),
      catch: (cause) =>
        new FeatureProviderDeliverySmokeError({ stage: "durable uncertainty", cause }),
    });
    const saved = yield* durable;

    const replay = yield* Effect.gen(function* () {
      const client = yield* acquireSmokeClient(options.t3Home, "provider-delivery-reconnect");
      const environmentId = yield* readFeatureSmokeEnvironmentId(options.t3Home);
      yield* check("fresh authenticated environment", () => {
        NodeAssert.equal(environmentId, options.environmentId);
      });
      const receipt = yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](command);
      return {
        receipt,
        projection: yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId }),
      };
    }).pipe(Effect.scoped);
    const after = yield* readJournal();
    const retained = yield* durable;
    yield* check("same-command replay after a fresh authenticated connection", () => {
      NodeAssert.deepStrictEqual(replay.receipt, initial.receipt);
      NodeAssert.deepStrictEqual(replay.projection.runs, initial.terminal.runs);
      NodeAssert.deepStrictEqual(replay.projection.messages, initial.terminal.messages);
      NodeAssert.equal(replay.projection.providerTurns.length, 0);
      NodeAssert.deepStrictEqual(after, before);
      NodeAssert.deepStrictEqual(retained, saved);
    });
    return {
      scope: { environmentId: options.environmentId, projectId: options.projectId, threadId },
      commandId: command.commandId,
      sequence: initial.receipt.sequence,
      providerInput: consumed,
      attempts: before.filter((record) => record.stage === "attempted").length,
      acceptanceFrames: 0,
      contextDeliveryStatus: "uncertain" as const,
      sourceCommandUsedAuthenticatedRpc: true,
      freshAuthenticatedConnectionRetainedReceipt: true,
      sameCommandDidNotResend: true,
      nativeSessionResumeExercised: false,
      durable: retained,
    };
  },
);
