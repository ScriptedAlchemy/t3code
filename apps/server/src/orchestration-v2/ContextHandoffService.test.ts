import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import {
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  OrchestrationV2ContextHandoffJson,
  withMessageSenderNote,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  historicalMessage,
  historyCost,
  renderHistory,
  REPLACEMENT_HANDOFF_TOKEN_CAP,
} from "@t3tools/provider-core/server/handoffBudget";
import {
  deliverContextHandoffs,
  refreshHistoricalMessageSources,
} from "./ContextHandoffDelivery.ts";
import {
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2,
  emptyProjection,
} from "./ProjectionStore.ts";

const layerTest = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-" })),
  Layer.provide(NodeServices.layer),
);
const decodeHistoricalMessage = Schema.decodeUnknownSync(OrchestrationV2HistoricalMessage);
const encodeHandoff = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ContextHandoffJson));
const decodeHandoff = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ContextHandoffJson),
);

function threadFixture(threadId: ThreadId): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:handoff"),
    title: "Handoff source",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): Extract<OrchestrationV2TurnItem, { readonly type: "user_message" | "assistant_message" }> {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "user",
            id: "one",
            text: "What did we decide? data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK38AAAAASUVORK5CYII=",
            ordinal: 1,
          }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.notInclude(handoff.summaryText, "data:image/png");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("drops older turns once a newer turn is truncated", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "older", text: "OLDER_TURN", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "truncated",
            text: `${"x".repeat(35_000)} final words`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(handoff.summaryText, "Assistant:\n... final words");
      assert.notInclude(handoff.summaryText, "OLDER_TURN");
    }),
  );
});

it.layer(layerTest)("ContextHandoffService provider handoff", (it) => {
  it.effect.each([true, false])(
    "stores selected evidence once and delivers it intact after recovery (native=%s)",
    (native) =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const user = importedItem({
          role: "user",
          id: "tool-history-user",
          text: "Check the failing tests and preserve the exact diagnostics.",
          ordinal: 1,
        });
        const commandOutput = `COMMAND_EVIDENCE_SENTINEL\n${"Assertion failed: expected 日本語 🧪\n".repeat(30)}`;
        const toolInput = "PRIVATE_TOOL_INPUT_SENTINEL";
        const toolOutput = "PRIVATE_TOOL_OUTPUT_SENTINEL";
        const toolReference = "Tool call: diagnostics (arguments and result not included)";
        const command: OrchestrationV2TurnItem = {
          ...user,
          id: TurnItemId.make("item:handoff-command"),
          type: "command_execution",
          ordinal: 2,
          status: "failed",
          input: "vp test",
          output: commandOutput,
          exitCode: 1,
        };
        const tool: OrchestrationV2TurnItem = {
          ...user,
          id: TurnItemId.make("item:handoff-tool"),
          type: "dynamic_tool",
          ordinal: 3,
          toolName: "diagnostics",
          input: { path: toolInput },
          output: { result: toolOutput },
        };
        const sentMessage = "SENT_MESSAGE_SENTINEL: The diagnostic is ready.";
        const sent: OrchestrationV2TurnItem = {
          ...tool,
          id: TurnItemId.make("item:handoff-sent-message"),
          ordinal: 4,
          toolName: "send_to_user",
          input: { message: sentMessage },
          output: { sentMessage },
        };
        const oversized = importedItem({
          role: "assistant",
          id: "handoff-oversized",
          ordinal: 5,
          text: `OMITTED_EVIDENCE_SENTINEL${"x".repeat(80_000)}`,
        });
        const target: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("provider-thread:compact-receipt"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerSessionId: null,
          appThreadId: user.threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("codex"),
            strength: "strong",
            nativeId: "native:compact-receipt",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: user.updatedAt,
          updatedAt: user.updatedAt,
        };
        const handoff = yield* service.prepareProviderHandoff({
          threadId: user.threadId,
          targetRunId: RunId.make("run:compact-receipt"),
          transferId: null,
          fromProviderThreadIds: [],
          toProviderThreadId: target.id,
          fromProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
          toProviderInstanceId: target.providerInstanceId,
          coveredRunOrdinals: { from: 1, to: 3 },
          strategy: native ? "delta_since_target_last_seen" : "full_thread_summary",
          items: [user, command, tool, sent, oversized],
          createdAt: user.updatedAt,
        });
        const assertStoredEvidence = (encoded: string) => {
          assert.lengthOf(encoded.match(/COMMAND_EVIDENCE_SENTINEL/g) ?? [], 1);
          assert.lengthOf(encoded.match(/Tool call: diagnostics/g) ?? [], 1);
          assert.lengthOf(encoded.match(/SENT_MESSAGE_SENTINEL/g) ?? [], 1);
          assert.notInclude(encoded, toolInput);
          assert.notInclude(encoded, toolOutput);
          assert.notInclude(encoded, "OMITTED_EVIDENCE_SENTINEL");
        };
        const encoded = yield* encodeHandoff(handoff);
        assertStoredEvidence(encoded);
        assert.include(handoff.summaryText, "t3_thread_read");
        assert.include(handoff.summaryText, user.threadId);
        assert.include(handoff.summaryText, "Selected 4 intact items; omitted 1 item.");
        assert.isBelow(Buffer.byteLength(handoff.summaryText), 2_000);
        assert.deepEqual(handoff.history?.omittedItemIds, [oversized.id]);
        const selected = handoff.history!.messages;
        assert.include(
          selected.find((message) => message.itemId === command.id)!.text,
          commandOutput,
        );
        assert.equal(selected.find((message) => message.itemId === tool.id)?.text, toolReference);
        const sentEvidence = selected.find((message) => message.itemId === sent.id);
        assert.equal(sentEvidence?.kind, "assistant_message");
        assert.equal(sentEvidence?.text, sentMessage);

        let durable = yield* decodeHandoff(encoded);
        const delivery = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread: target,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: (history) => {
            assert.deepEqual(history.messages, selected);
            assert.isAtMost(historyCost(history.messages, history.context), 16_000);
            return Effect.succeed(native);
          },
          persist: (value) =>
            Effect.sync(() => {
              durable = value;
            }),
        });
        yield* delivery.delivered;
        if (native) assert.equal(delivery.context, "");
        else {
          assert.include(delivery.context, commandOutput);
          assert.include(delivery.context, toolReference);
          assert.include(delivery.context, sentMessage);
          assert.notInclude(delivery.context, toolInput);
          assert.notInclude(delivery.context, toolOutput);
          assert.notInclude(delivery.context, "OMITTED_EVIDENCE_SENTINEL");
        }
        assert.deepEqual(
          durable.delivery?.itemIds,
          selected.map((message) => message.itemId),
        );
        assert.include(durable.history?.omittedItemIds ?? [], oversized.id);
        assert.deepEqual(durable.delivery?.omittedItemIds, []);
        assert.equal(durable.delivery?.status, native ? "injected" : "inline");
        assertStoredEvidence(yield* encodeHandoff(durable));

        const bytes = "AQID".repeat(10_000);
        const oldText = `Keep the recovery decision. data:image/png;base64,${bytes} Continue the patch.`;
        const { history: oldHistory, ...withoutHistory } = handoff;
        for (const legacy of [false, true]) {
          const recovered = yield* decodeHandoff(
            yield* encodeHandoff(
              legacy
                ? { ...withoutHistory, summaryText: oldText }
                : {
                    ...handoff,
                    history: {
                      ...oldHistory!,
                      messages: [{ ...selected[0]!, text: oldText }],
                    },
                  },
            ),
          );
          const original = yield* encodeHandoff(recovered);
          const clean = yield* deliverContextHandoffs({
            handoffs: [recovered],
            providerThread: target,
            budget: 4_000,
            alreadyDeliveredItemIds: new Set(),
            inject: (value) => {
              const text = JSON.stringify(value);
              assert.include(text, "Keep the recovery decision.");
              assert.include(text, "Continue the patch.");
              assert.notInclude(text, bytes);
              return Effect.succeed(native);
            },
            persist: () => Effect.void,
          });
          if (!native) {
            assert.include(clean.context, "Keep the recovery decision.");
            assert.include(clean.context, "Continue the patch.");
            assert.notInclude(clean.context, bytes);
          }
          assert.equal(yield* encodeHandoff(recovered), original);
        }
      }),
  );

  it.effect(
    "keeps the six newest messages when a large subagent result fits the replacement budget",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
        const threadId = ThreadId.make("thread:fresh-tail");
        const base = {
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed" as const,
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const say = (
          id: string,
          role: "user" | "assistant",
          text: string,
          ordinal: number,
        ): OrchestrationV2TurnItem => importedItem({ role, id, text, ordinal });
        const crowded = ["FRESH_4", "FRESH_5", "FRESH_6"].map((marker, index) =>
          say(
            marker,
            index % 2 === 0 ? "user" : "assistant",
            `${marker}\n${"m".repeat(18_000)}`,
            index + 1,
          ),
        );
        const subagent = {
          ...base,
          id: TurnItemId.make("item:large-subagent"),
          ordinal: 4,
          type: "subagent" as const,
          subagentId: NodeId.make("node:large-subagent"),
          origin: "app_owned" as const,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: null,
          prompt: "Investigate the failure",
          result: `SUBAGENT_RESULT\n${"s".repeat(45_000)}`,
        } satisfies OrchestrationV2TurnItem;
        const recent = ["FRESH_1", "FRESH_2", "FRESH_3"].map((marker, index) =>
          say(marker, index % 2 === 0 ? "assistant" : "user", marker, index + 5),
        );
        const handoff = yield* service.prepareProviderHandoff({
          threadId,
          targetRunId: RunId.make("run:fresh-tail"),
          transferId: null,
          fromProviderThreadIds: [],
          toProviderThreadId: ProviderThreadId.make("provider-thread:fresh-tail"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "full_thread_summary",
          tokenCap: REPLACEMENT_HANDOFF_TOKEN_CAP,
          items: [say("opening", "user", "OPENING", 0), ...crowded, subagent, ...recent],
          createdAt: now,
        });
        const kept = handoff.history?.messages.map((message) => message.text).join("\n") ?? "";
        for (const marker of ["FRESH_1", "FRESH_2", "FRESH_3", "FRESH_4", "FRESH_5", "FRESH_6"]) {
          assert.include(kept, marker, "the six newest messages stay in the handoff");
        }
        assert.notInclude(kept, "SUBAGENT_RESULT");
        assert.include(handoff.history?.omittedItemIds ?? [], subagent.id);
        assert.isAtMost(
          historyCost(handoff.history?.messages ?? [], handoff.summaryText),
          REPLACEMENT_HANDOFF_TOKEN_CAP,
        );
      }),
  );
});

it.layer(layerTest)("ContextHandoffService runs that never started", (it) => {
  it.effect("leaves out only queued messages, whatever else the caller passes", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
      const threadId = ThreadId.make("thread:never-started");
      const cases = [
        // Sent directly and cancelled by a restart: the timeline still shows it.
        { text: "SENT_DIRECTLY", inputIntent: "turn_start", status: "cancelled", startedAt: null },
        { text: "DELETED", inputIntent: "queued_turn", status: "cancelled", startedAt: null },
        // A restart queues the new input on a run whose original prompt was already delivered.
        { text: "BEFORE_RESTART", inputIntent: "queued_turn", status: "queued", startedAt: null },
        { text: "WAITING", inputIntent: "queued_turn", status: "queued", startedAt: null },
        { text: "STOPPED", inputIntent: "queued_turn", status: "cancelled", startedAt: now },
        // A fork keeps a run it inherited after the source rolls it back, so callers decide.
        { text: "INHERITED", inputIntent: "turn_start", status: "rolled_back", startedAt: now },
      ] as const;
      const runs = cases.map(({ text, status, startedAt }, index) =>
        makeRun(threadId, RunId.make(`run:${text}`), now, {
          ordinal: index + 1,
          userMessageId: MessageId.make(
            text === "BEFORE_RESTART" ? "message:new" : `message:${text}`,
          ),
          status,
          startedAt,
        }),
      );
      const handoff = yield* service.prepareProviderHandoff({
        threadId,
        targetRunId: RunId.make("run:target"),
        transferId: null,
        fromProviderThreadIds: [],
        toProviderThreadId: ProviderThreadId.make("provider-thread:never-started"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: cases.length },
        strategy: "full_thread_summary",
        runs,
        items: cases.map(({ text, inputIntent }, index) => {
          const item = importedItem({ role: "user", id: text, text, ordinal: index });
          return item.type === "user_message"
            ? { ...item, threadId, runId: runs[index]!.id, inputIntent }
            : item;
        }),
        createdAt: now,
      });
      assert.deepEqual(
        handoff.history?.messages.map(({ text }) => text),
        ["SENT_DIRECTLY", "BEFORE_RESTART", "STOPPED", "INHERITED"],
      );
    }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("keeps a long answer and its Reply link within the token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
      const answer = importedItem({
        role: "assistant",
        id: "long-reply",
        text: replyText,
        ordinal: 2,
      });
      const reply = importedItem({
        role: "user",
        id: "reply",
        text: "[Plan](t3-context://v1/response/plan) Use that.",
        ordinal: 3,
      });
      if (reply.type !== "user_message") return assert.fail("Expected a user message");
      const response = {
        version: 1,
        kind: "response",
        contextId: ComposerContextId.make("plan"),
        label: "Plan",
        itemId: answer.id,
        citation: {
          version: 1,
          environmentId: EnvironmentId.make("local"),
          threadId: answer.threadId,
          messageId: MessageId.make("message:long-reply"),
          text: "Detailed plan.",
          start: 0,
          end: 14,
          prefix: "",
          suffix: "",
        },
      } as const;
      const removed = { ...response, contextId: ComposerContextId.make("removed") };
      const items = [
        importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
        answer,
        { ...reply, context: { version: 1, records: [response, removed] } as const },
      ];
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:handoff"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        strategy: "full_thread_summary",
        items,
      });
      const mergeBack = yield* service.prepareForkDelta({
        sourceThreadId: ThreadId.make("thread:legacy-context"),
        targetThreadId: ThreadId.make("thread:parent"),
        targetRunId: RunId.make("run:merge-back"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        deltaItems: items,
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });
      const expected = [
        "Write a plan",
        replyText,
        reply.text +
          '\n[Reply plan: t3_thread_read({"threadId":"thread:legacy-context","environmentId":"local","itemId":"turn-item:long-reply"})]',
      ];
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        expected,
      );
      assert.deepEqual(
        mergeBack.history?.messages.map((message) => message.text),
        expected,
      );
      assert.equal(handoff.history?.omittedItems, 0);
    }),
  );

  it.effect(
    "preserves attached Thread context sources across provider handoff and fork delta",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const attachedThreadId = ThreadId.make(
          "mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        );
        const contextId = ComposerContextId.make(
          "thread_mcp-launch-0123456789abcdef0123456789abcd-1a2b3c4d5e6f7890",
        );
        const followUp = importedItem({
          role: "user",
          id: "attached-thread",
          text: `Coordinate with [Example attached thread](t3-context://v1/thread/${contextId}).`,
          ordinal: 1,
        });
        if (followUp.type !== "user_message") return assert.fail("Expected a user message");
        const attached = {
          version: 1,
          kind: "thread",
          contextId,
          label: "Example attached thread",
          environmentId: EnvironmentId.make("env-remote"),
          threadId: attachedThreadId,
          title: "Example attached thread",
        } as const;
        const unreferenced = {
          ...attached,
          contextId: ComposerContextId.make("thread_removed"),
          threadId: ThreadId.make("thread:removed"),
        } as const;
        const items = [
          {
            ...followUp,
            context: { version: 1, records: [attached, attached, unreferenced] } as const,
          },
        ];
        const handoff = yield* service.prepareProviderHandoff({
          threadId: ThreadId.make("thread:legacy-context"),
          targetRunId: RunId.make("run:handoff-thread-context"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("antigravity"),
          coveredRunOrdinals: { from: 1, to: 1 },
          createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
          strategy: "full_thread_summary",
          items,
        });
        const mergeBack = yield* service.prepareForkDelta({
          sourceThreadId: ThreadId.make("thread:legacy-context"),
          targetThreadId: ThreadId.make("thread:parent"),
          targetRunId: RunId.make("run:merge-back-thread-context"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: 1 },
          deltaItems: items,
          createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        });
        const expected = [
          followUp.text +
            `\n[Thread ${contextId}: t3_thread_read({"threadId":"${attachedThreadId}","environmentId":"env-remote"})]`,
        ];
        assert.deepEqual(
          handoff.history?.messages.map((message) => message.text),
          expected,
        );
        assert.deepEqual(
          mergeBack.history?.messages.map((message) => message.text),
          expected,
        );
      }),
  );

  it.effect("carries comments and excerpts the user attached, apart from the message text", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const element = {
        pageUrl: "http://localhost:5173/cart",
        pageTitle: "Cart",
        tagName: "button",
        selector: "#checkout",
        htmlPreview: "<button id='checkout'>Pay</button>",
        componentName: "CheckoutButton",
        source: null,
        styles: "color: rgb(1, 2, 3);",
      };
      const records = [
        {
          version: 1,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          label: "cart.ts L4",
          sectionId: "section",
          sectionTitle: "Working tree",
          filePath: "src/cart.ts",
          startIndex: 4,
          endIndex: 4,
          rangeLabel: "L4",
          text: "Please rename this to grandTotal73",
          diff: `+const total = 1;\n${"+x\n".repeat(4_000)}`,
        },
        {
          version: 1,
          kind: "preview-annotation",
          contextId: ComposerContextId.make("annotation"),
          label: "Cart",
          annotationId: "annotation",
          pageUrl: element.pageUrl,
          pageTitle: element.pageTitle,
          comment: "Make this button wider",
          targetSummary: "button#checkout",
          styleChanges: ["width: 240px"],
          elements: [element],
        },
        {
          version: 1,
          kind: "element",
          contextId: ComposerContextId.make("picked"),
          label: "button",
          ...element,
        },
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("terminal"),
          label: "zsh 1-2",
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 1,
          lineEnd: 2,
          text: "$ vp test\nFAIL cart.test.ts",
        },
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("removed"),
          label: "zsh 9",
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 9,
          lineEnd: 9,
          text: "removed from the message",
        },
      ] as const;
      const commented = importedItem({
        role: "user",
        id: "commented",
        text: "Fix [cart.ts L4](t3-context://v1/review-comment/comment) [Cart](t3-context://v1/preview-annotation/annotation) [button](t3-context://v1/element/picked) [zsh 1-2](t3-context://v1/terminal/terminal)",
        ordinal: 1,
      });
      if (commented.type !== "user_message") return assert.fail("Expected a user message");
      const items = [{ ...commented, context: { version: 1, records } as const }];
      const createdAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const route = {
        targetRunId: RunId.make("run:handoff-comments"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("claude"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt,
      };
      const handoffs = [
        yield* service.prepareProviderHandoff({
          ...route,
          threadId: commented.threadId,
          strategy: "full_thread_summary",
          items,
        }),
        yield* service.prepareForkDelta({
          ...route,
          sourceThreadId: commented.threadId,
          targetThreadId: ThreadId.make("thread:parent"),
          deltaItems: items,
        }),
        yield* service.prepareLegacyImport({ ...route, threadId: commented.threadId, items }),
      ];
      for (const handoff of handoffs) {
        const message = handoff.history?.messages[0];
        assert.equal(message?.text, commented.text);
        assert.equal(
          message?.attachedComments,
          [
            "[Review comment comment]",
            "file: src/cart.ts",
            "range: L4 (4-4)",
            "section: Working tree",
            "comment:",
            "  Please rename this to grandTotal73",
            "[Preview annotation annotation]",
            "page: Cart",
            "url: http://localhost:5173/cart",
            "comment: Make this button wider",
            "targets: button#checkout",
            "requested visual changes:",
            "- width: 240px",
            "element 1:",
            "  url: http://localhost:5173/cart",
            "  tag: button",
            "  title: Cart",
            "  selector: #checkout",
            "  component: CheckoutButton",
            "[Element picked]",
            "url: http://localhost:5173/cart",
            "tag: button",
            "title: Cart",
            "selector: #checkout",
            "component: CheckoutButton",
          ].join("\n"),
        );
        const excerpts = message?.attachedExcerpts ?? "";
        assert.include(excerpts, "[Review comment comment diff]\n+const total = 1;\n+x");
        // The diff takes the whole allowance, so the later captures are left out, not the message.
        assert.isTrue(excerpts.endsWith("\n[truncated]"));
        assert.isBelow(excerpts.length, 8_100);
        assert.notInclude(excerpts, "FAIL cart.test.ts");
        assert.notInclude(`${message?.attachedComments}${excerpts}`, "removed from the message");
      }
      assert.deepEqual(
        ContextHandoffService.attachedContext(
          { ...commented, context: { version: 1, records: records.slice(3) } },
          8_000,
        ),
        { attachedExcerpts: "[Terminal terminal zsh lines 1-2]\n$ vp test\nFAIL cart.test.ts" },
      );
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use t3_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const bytes = "AQID".repeat(10_000);
    const sourceText = `Keep the side-chat decision. data:image/png;base64,${bytes} Continue the patch.`;
    const sourceItem = importedItem({
      role: "user",
      id: "binary-context",
      text: sourceText,
      ordinal: 1,
    });
    for (const digest of [[sourceItem], [`- User: ${sourceText}`]]) {
      const clean = ContextHandoffService.makeSideChatContext({ parentThreadId, digest });
      assert.include(clean, "Keep the side-chat decision.");
      assert.include(clean, "Continue the patch.");
      assert.notInclude(clean, "data:image/png");
      assert.notInclude(clean, bytes);
    }
    assert.equal(sourceItem.text, sourceText);

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    const framing =
      "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
    const pointer = `Use t3_thread_read on thread ${parentThreadId} to see the main thread's live state.`;
    assert.equal(framingOnly, [framing, "", pointer].join("\n"));
    assert.equal(
      ContextHandoffService.makeSideChatContext({ parentThreadId, digest: ["- User: hello"] }),
      [
        framing,
        "",
        "Main thread activity since this side chat's starting point:",
        "- User: hello",
        "",
        pointer,
      ].join("\n"),
    );

    const agentRow: OrchestrationV2TurnItem = {
      id: TurnItemId.make("turn-item:agent"),
      threadId: parentThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe("2026-07-20T00:00:00.000Z"),
      type: "user_message",
      messageId: MessageId.make("message:agent"),
      inputIntent: "turn_start",
      text: "From an agent",
      attachments: [],
      createdBy: "agent",
      creationSource: "mcp",
    };
    assert.include(
      ContextHandoffService.makeSideChatContext({ parentThreadId, digest: [agentRow] }),
      "- agent (mcp; sender thread unavailable): From an agent",
    );

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("preserves incoming message sources in side chats and fork summaries", () =>
  Effect.gen(function* () {
    const source = importedItem({
      role: "user",
      id: "sender",
      text: "Draft the next plan",
      ordinal: 1,
    });
    if (source.type !== "user_message") return assert.fail("Expected user message fixture");
    const cases: ReadonlyArray<{
      readonly item: typeof source;
      readonly label: string;
    }> = [
      { item: source, label: "User" },
      {
        item: { ...source, senderThreadId: ThreadId.make("thread:coordinator") },
        label: 'agent (thread "thread:coordinator")',
      },
      {
        item: {
          ...source,
          linkedSender: {
            environmentId: EnvironmentId.make("environment:lab"),
            threadId: ThreadId.make("thread:linked"),
            title: "Lab coordinator",
          },
        },
        label: 'agent "Lab coordinator" (thread "thread:linked", environment "environment:lab")',
      },
      {
        item: { ...source, createdBy: "agent", creationSource: "mcp" },
        label: "agent (mcp; sender thread unavailable)",
      },
      {
        item: { ...source, createdBy: "system" },
        label: "system event (server)",
      },
    ];
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    for (const { item, label } of cases) {
      const expected = `- ${label}: ${item.text}`;
      assert.include(
        ContextHandoffService.makeSideChatContext({
          parentThreadId: source.threadId,
          digest: [item],
        }),
        expected,
      );
      const handoff = yield* service.prepareForkDelta({
        sourceThreadId: source.threadId,
        targetThreadId: ThreadId.make("thread:target"),
        targetRunId: RunId.make("run:target"),
        transferId: null,
        fromProviderThreadIds: [],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        deltaItems: [item],
        createdAt: DateTime.makeUnsafe(0),
      });
      assert.include(handoff.summaryText, expected);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "recovers stored history attribution without replacing its text or guessing missing senders",
  () =>
    Effect.gen(function* () {
      const source = importedItem({
        role: "user",
        id: "canonical",
        text: "Draft the next plan",
        ordinal: 1,
      });
      if (source.type !== "user_message") return assert.fail("Expected user message fixture");
      const forwarded = {
        ...source,
        createdBy: "agent" as const,
        senderThreadId: ThreadId.make("thread:coordinator"),
      };
      const human = {
        ...source,
        id: TurnItemId.make("item:human"),
        messageId: MessageId.make("message:human"),
        text: "Compare both plans first.",
      };
      const notice = {
        ...source,
        id: TurnItemId.make("item:notice"),
        messageId: MessageId.make("message:notice"),
        text: "The delegated review finished.",
      };
      const scheduled = {
        ...source,
        scheduledTaskId: ScheduledTaskId.make("nightly-checks"),
        id: TurnItemId.make("item:scheduled"),
        messageId: MessageId.make("message:scheduled"),
      };
      const missingMessage = {
        ...source,
        id: TurnItemId.make("item:missing-message"),
        messageId: MessageId.make("message:missing"),
      };
      const conversationMessage = (item: typeof source): OrchestrationV2ConversationMessage => ({
        id: item.messageId,
        threadId: item.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        role: "user",
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
        text: item.text,
        attachments: [],
        streaming: false,
        createdAt: item.updatedAt,
        updatedAt: item.updatedAt,
      });
      const canonicalMessages = [
        conversationMessage(forwarded),
        conversationMessage(human),
        conversationMessage(scheduled),
        {
          ...conversationMessage(notice),
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: notice.text,
          },
        } satisfies OrchestrationV2ConversationMessage,
      ];
      const known = historicalMessage(forwarded)!;
      const { provenance: _provenance, ...oldForwarded } = known;
      const saved: ReadonlyArray<OrchestrationV2HistoricalMessage> = [
        { ...oldForwarded, status: "interrupted" },
        { ...historicalMessage(human)!, senderUnknown: true },
        { ...oldForwarded, itemId: TurnItemId.make("item:missing") },
        { ...oldForwarded, text: "An earlier body with no known sender" },
        { ...oldForwarded, runId: RunId.make("run:other") },
        { ...known, itemId: TurnItemId.make("item:missing-known") },
        historicalMessage(notice)!,
        { ...known, itemId: missingMessage.id },
        historicalMessage(missingMessage)!,
        { ...known, text: withMessageSenderNote(forwarded, forwarded.text) },
        {
          ...historicalMessage(scheduled)!,
          provenance: { createdBy: "system", creationSource: "web" },
          text: withMessageSenderNote(scheduled, scheduled.text),
        },
      ];
      const requested: Array<ReadonlyArray<TurnItemId>> = [];
      const thread = threadFixture(source.threadId);
      const projection = {
        ...emptyProjection({
          id: EventId.make("event:source-thread"),
          type: "thread.created",
          threadId: source.threadId,
          occurredAt: thread.createdAt,
          payload: thread,
        }),
        turnItems: [forwarded, human, notice, missingMessage, scheduled],
      };
      const refreshed = yield* refreshHistoricalMessageSources(saved).pipe(
        Effect.provide(
          Layer.mock(ProjectionStoreV2)({
            getThreadRecords: (threadId, _fields, filter) => {
              assert.equal(threadId, source.threadId);
              requested.push(filter?.turnItemIds ?? []);
              return Effect.succeed(projection);
            },
            getMessagesById: (threadId, messageIds) => {
              assert.equal(threadId, source.threadId);
              assert.deepEqual(
                messageIds,
                projection.turnItems.map((entry) => entry.messageId),
              );
              return Effect.succeed(new Map(canonicalMessages.map((entry) => [entry.id, entry])));
            },
          }),
        ),
      );
      assert.lengthOf(requested, 1);
      assert.lengthOf(requested[0]!, 7);
      assert.deepEqual(refreshed[0]?.provenance, known.provenance);
      assert.equal(refreshed[0]?.status, "interrupted");
      assert.isUndefined(refreshed[1]?.provenance);
      assert.isUndefined(refreshed[1]?.senderUnknown);
      for (const index of [2, 3, 4]) assert.isTrue(refreshed[index]?.senderUnknown);
      assert.deepEqual(refreshed[5], saved[5]);
      assert.equal(refreshed[6]?.provenance?.createdBy, "system");
      assert.isUndefined(refreshed[6]?.senderUnknown);
      assert.deepEqual(refreshed[7], saved[7]);
      assert.isTrue(refreshed[8]?.senderUnknown);
      assert.deepEqual(
        refreshed.slice(0, -2).map((entry) => entry.text),
        saved.slice(0, -2).map((entry) => entry.text),
      );
      assert.equal(refreshed.at(-2)?.text, forwarded.text);
      assert.deepEqual(refreshed.at(-2)?.provenance, known.provenance);
      for (const entry of [historicalMessage(scheduled)!, refreshed.at(-1)!]) {
        assert.equal(entry.text, scheduled.text);
        const stored = decodeHistoricalMessage(entry);
        const rendered = renderHistory([stored], "Historical context");
        assert.include(rendered, 'scheduled task "nightly-checks"');
        assert.notInclude(rendered, "Carry out the configured task");
      }
      assert.isUndefined(saved[0]?.provenance);
    }),
);

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      ...threadFixture(threadId),
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getBoundedHandoffItems: () => Effect.succeed([]),
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null as never,
    activeAttemptId: null,
    status: "completed" as const,
    queuePosition: null,
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...importedItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:clear-fork"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
    createdAt: clearNow,
    updatedAt: clearNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getBoundedHandoffItems: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearAncestorId
          ? [clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1)]
          : sourceItems,
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
            }) as never,
      ),
  };
  const { items } = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => ("type" in item && item.type === "user_message" ? item.text : ""));
});

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        clearUserItem("new", clearSourceId, clear, "after clear", 2),
      ],
    );
    assert.deepEqual(texts, ["after clear"]);
  }),
);
