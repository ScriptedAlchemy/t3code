import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import {
  CommandId,
  ThreadId,
  type MessageId,
  type ProjectId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
import {
  conversationFollowUp,
  conversationPrompts,
  conversationSummary,
  conversationTask,
  conversationIdentity,
  conversationKind,
} from "@t3tools/plugin-thread-context/conversation-metadata";
import { draftButton, draftText } from "@t3tools/plugin-thread-context/draft-metadata";
import { notes, policy, setSource } from "@t3tools/plugin-thread-context/context-sources";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { completionNotices, providerInputs } from "./policyRecoveryChecks.ts";
import type { PolicyRecoveryClient } from "./policyRecoveryClient.ts";

const threadId = ThreadId.make("plugin-conversation");
const heldPrompt = "Work on this [fixture:hold]";
const steerDraft = "Keep this draft, then send it";
/** The composer plugin adds its text to the end of the draft. */
const steerPrompt = `${steerDraft} ${draftText}`;
const indexNotice = "Index complete: 3 files, 7 symbols.";
const block = (plugin: string, contributor: string, item: string, text: string) =>
  `[Plugin context: ${plugin}/${contributor}/${item}]\n${text}`;
/** Context starts its own line; a quoted child reply does not. */
const contextCount = (text: string) => text.match(/^\[Plugin context: /gm)?.length;
const sourceBlock = ({ identity, declaration }: typeof notes, text: string) =>
  block(identity.pluginId, declaration.localId, declaration.localId, text);
const policyBlock = sourceBlock(
  policy,
  "Project policy: Keep repository changes confined to the active project.",
);
const bothBlocks = [
  policyBlock,
  sourceBlock(notes, "Project note: Prefer small changes that keep existing behavior."),
].join("\n\n");

interface Tools {
  readonly client: PolicyRecoveryClient;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly enter: (step: string) => void;
  readonly waitForThread: <A>(
    threadId: ThreadId,
    select: (projection: OrchestrationV2ThreadProjection) => A | undefined,
  ) => Promise<A>;
  /** Long enough for a duplicate run to appear. */
  readonly settle: () => Promise<void>;
  /** Deletes the index plugin's installed helper, so its next run fails. */
  readonly breakIndex: () => Promise<void>;
  readonly view: {
    readonly open: (threadId: ThreadId) => Promise<void>;
    readonly send: (text: string, action: "Submit message" | "Steer message") => Promise<void>;
    readonly draft: (text?: string) => Promise<string | null>;
    /** Waits for the whole draft, which can appear just after its thread does. */
    readonly showsDraft: (expected: string) => Promise<void>;
    /** Runs the index plugin and waits for the result it shows. */
    readonly index: (expected: string) => Promise<void>;
    readonly press: (name: string) => Promise<void>;
    readonly answer: (summary: string, decision: "Approve" | "Decline") => Promise<void>;
    readonly capture: (name: string) => Promise<unknown>;
  };
}

/** An input the conversation expects the provider to have received, by the identities seen live. */
interface ExpectedInput {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
  readonly phase: "start" | "steer";
  /** The user-visible message. The child's completion becomes a notification instead. */
  readonly text: string | undefined;
  readonly context: string;
  /** Everything the provider reported receiving. */
  readonly messageText: string;
}

/**
 * Drives one conversation in which two plugins supply context, a third decides its policy, and two
 * more work from the composer.
 */
export async function runPluginConversation(tools: Tools): Promise<ReadonlyArray<ExpectedInput>> {
  const { client, projectId, enter, view, waitForThread } = tools;
  const expected: ExpectedInput[] = [];
  /** Waits for the run's input and records what the provider must have received. */
  const receive = async (
    target: ThreadId,
    phase: "start" | "steer",
    context: string,
    text?: string,
    author: "user" | "host" = "user",
  ) => {
    const known = new Set(expected.map((input) => input.messageId));
    const received = await waitForThread(target, (projection) => {
      const input = providerInputs(projection).find(
        (entry) => entry.phase === phase && !known.has(entry.messageId),
      );
      if (input === undefined) return undefined;
      const message = projection.messages.find((entry) => entry.id === input.messageId);
      return { ...input, text: message?.text };
    });
    if (text !== undefined)
      NodeAssert.equal(received.text, text, "The stored message is unchanged.");
    const { runId, messageId, messageText, receivedAt } = received;
    const beforeMessage = `${context}\n\nCurrent message:\n`;
    NodeAssert.ok(
      messageText.startsWith(beforeMessage),
      "The provider got exactly the expected context before the message.",
    );
    NodeAssert.equal(
      contextCount(messageText),
      contextCount(context),
      "The provider got each context once.",
    );
    // T3 introduces the messages it writes itself, so only the user's arrive exactly as written.
    if (author === "user")
      NodeAssert.equal(
        messageText,
        `${beforeMessage}${text}`,
        "The provider got only what was sent.",
      );
    const entry = { threadId: target, runId, messageId, phase, text, context, messageText };
    expected.push(entry);
    return { ...entry, receivedAt };
  };
  const completed = (runId: RunId) =>
    waitForThread(threadId, (projection) =>
      projection.runs.find((run) => run.id === runId && run.status === "completed"),
    );
  /** Answers the pending card, which must be the newest thing in the transcript. */
  const answer = async (decision: "Approve" | "Decline") => {
    const newest = await waitForThread(threadId, ({ visibleTurnItems }) =>
      visibleTurnItems.some(
        ({ item }) => item.type === "system_notice" && item.policyApproval?.status === "pending",
      )
        ? visibleTurnItems.at(-1)?.item
        : undefined,
    );
    NodeAssert.equal(
      newest.type === "system_notice" ? newest.policyApproval?.status : newest.type,
      "pending",
      "The approval card follows the transcript.",
    );
    await view.answer(conversationSummary, decision);
  };
  const indexNotices = (projection: OrchestrationV2ThreadProjection) =>
    projection.visibleTurnItems.flatMap(({ item }) =>
      item.type === "system_notice" && item.message.startsWith("Index ") ? [item.message] : [],
    );
  const approvals = async () =>
    (await client.approvals(projectId, threadId)).map(({ summary, status }) => [summary, status]);

  enter("creating the guided conversation");
  await Effect.runPromise(
    client.rpc[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      createdBy: "user",
      creationSource: "web",
      title: "Plugin conversation",
      titleRenamed: true,
      modelSelection: { instanceId: tools.providerInstanceId, model: "saved-model" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      policySelection: BUILTIN_CHAT_POLICY_BINDING,
    }),
  );
  const { pluginId } = conversationIdentity;
  const { localId, contractVersion, configVersion } = conversationKind;
  await Effect.runPromise(
    client.rpc[ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy]({
      scope: client.scopeOf(projectId, threadId),
      commandId: CommandId.make(`${threadId}:bind`),
      expectedBindingRevision: 1,
      selection: { kind: { pluginId, localId, contractVersion }, configVersion, config: {} },
    }),
  );

  enter("indexing from the composer");
  await view.open(threadId);
  await view.draft(heldPrompt);
  await view.index("Indexed 3/3 files · 7 symbols");
  NodeAssert.equal(await view.draft(), heldPrompt, "Indexing keeps the draft.");
  await waitForThread(threadId, (projection) =>
    indexNotices(projection).length > 0 ? true : undefined,
  );
  enter("starting a held turn with context from two plugins");
  await view.send(heldPrompt, "Submit message");
  const held = await receive(threadId, "start", bothBlocks, heldPrompt);

  enter("leaving and returning with an unsent draft");
  await view.draft(steerDraft);
  await view.open(ThreadId.make("policy-recovery-decline"));
  await view.showsDraft("");
  await view.open(threadId);
  await view.showsDraft(steerDraft);
  enter("adding the composer plugin's text to the draft");
  await view.press(draftButton);
  await view.showsDraft(steerPrompt);

  enter("removing one source and steering with the kept draft");
  const { featurePlugins } = await Effect.runPromise(client.rpc[WS_METHODS.serverGetConfig]({}));
  const note = featurePlugins?.find((plugin) => plugin.pluginId === notes.identity.pluginId);
  NodeAssert.ok(note?.generation, "The note plugin is active.");
  const { hostApiVersion: _version, ...identity } = notes.identity;
  await Effect.runPromise(
    client.rpc[WS_METHODS.pluginsCommand]({
      ...identity,
      generation: note.generation,
      domainId: notes.domain.localId,
      commandName: setSource.localId,
      commandVersion: setSource.version,
      requestId: `${threadId}:remove-note`,
      commandId: CommandId.make(`${threadId}:remove-note`),
      scope: client.scopeOf(projectId, threadId),
      input: { text: null },
    }),
  );
  await view.press("Steer message");
  const steer = await receive(threadId, "steer", policyBlock, steerPrompt);
  NodeAssert.equal(steer.runId, held.runId, "The draft steers the held run.");
  await view.capture("conversation-steered");

  enter("stopping the held turn");
  await view.press("Stop generation");
  await waitForThread(threadId, (projection) =>
    projection.runs.find(
      (run) =>
        run.id === held.runId && (run.status === "interrupted" || run.status === "cancelled"),
    ),
  );
  // The composer also ignores Send clicks for a moment after Stop.
  await tools.settle();
  NodeAssert.deepEqual(await approvals(), [], "A stopped turn proposes no follow-up.");

  enter("losing the index helper");
  await tools.breakIndex();
  await view.index("Index failed. Start again to retry.");

  enter("approving one follow-up");
  await view.send(conversationPrompts.followUp, "Submit message");
  await receive(threadId, "start", policyBlock, conversationPrompts.followUp);
  await answer("Approve");
  const followUp = await receive(threadId, "start", policyBlock, conversationFollowUp, "host");
  const approved = (await client.approvals(projectId, threadId)).find(
    ({ status }) => status === "approved",
  );
  NodeAssert.ok(approved?.resolvedAt, "The approval is recorded.");
  NodeAssert.ok(
    DateTime.toEpochMillis(followUp.receivedAt) >= Date.parse(approved.resolvedAt),
    "The provider got the follow-up only after it was approved.",
  );
  await completed(followUp.runId);
  enter("declining the next follow-up");
  await answer("Decline");
  await waitForThread(threadId, (projection) =>
    projection.visibleTurnItems.some(
      ({ item }) => item.type === "system_notice" && item.policyApproval?.status === "declined",
    )
      ? true
      : undefined,
  );
  NodeAssert.deepEqual((await approvals()).toSorted(), [
    [conversationSummary, "approved"],
    [conversationSummary, "declined"],
  ]);
  await view.capture("conversation-approvals");

  enter("delegating one review");
  await view.send(conversationPrompts.delegate, "Submit message");
  await receive(threadId, "start", policyBlock, conversationPrompts.delegate);
  const childId = await waitForThread(
    threadId,
    (projection) => projection.subagents[0]?.childThreadId ?? undefined,
  );
  // The note was removed only from its own thread.
  await receive(childId, "start", bothBlocks, conversationTask, "host");
  const wake = await receive(threadId, "start", policyBlock, undefined, "host");
  await completed(wake.runId);
  await tools.settle();

  enter("checking that nothing else ran");
  const final = await client.projection(threadId);
  const child = await client.projection(childId);
  const runIds = (target: ThreadId) => [
    ...new Set(expected.filter((input) => input.threadId === target).map((input) => input.runId)),
  ];
  NodeAssert.deepEqual(
    final.runs.map((run) => run.id),
    runIds(threadId),
    "Only the recorded runs exist.",
  );
  NodeAssert.deepEqual(
    child.runs.map((run) => run.id),
    runIds(childId),
    "The child runs once.",
  );
  for (const projection of [final, child])
    NodeAssert.deepEqual(
      providerInputs(projection)
        .map((input) => input.messageId)
        .toSorted(),
      expected
        .filter((input) => input.threadId === projection.thread.id)
        .map((input) => input.messageId)
        .toSorted(),
      "The provider got each message once.",
    );
  NodeAssert.deepEqual(
    [indexNotices(final), indexNotices(child)],
    [[indexNotice], []],
    "Only the finished index reports, and only in its own thread.",
  );
  NodeAssert.equal(final.subagents.length, 1, "The conversation has one child.");
  NodeAssert.deepEqual(
    completionNotices(final),
    [{ runId: wake.runId, taskIds: [final.subagents[0]!.id] }],
    "The child wakes its parent once.",
  );
  NodeAssert.equal((await approvals()).length, 2, "No further follow-up is proposed.");
  await view.capture("conversation-finished");
  return expected;
}

const Delivery = Schema.Struct({
  thread_id: Schema.String,
  status: Schema.String,
  request_json: Schema.fromJsonString(
    Schema.Struct({
      runId: Schema.String,
      messageId: Schema.String,
      phase: Schema.String,
      text: Schema.String,
    }),
  ),
  plan_json: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        pluginId: Schema.String,
        contributorId: Schema.String,
        items: Schema.Array(Schema.Struct({ localId: Schema.String, text: Schema.String })),
      }),
    ),
  ),
});
const decodeDeliveries = Schema.decodeUnknownSync(Schema.Array(Delivery));

/** The context plans a closed app's database holds for the conversation's threads. */
export function readContextDeliveries(
  databasePath: string,
  expected: ReadonlyArray<ExpectedInput>,
) {
  const threadIds = [...new Set(expected.map((input) => input.threadId))];
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = decodeDeliveries(
      database
        .prepare(
          `SELECT thread_id, status, request_json, plan_json FROM plugin_context_deliveries
           WHERE thread_id IN (${threadIds.map(() => "?").join()}) ORDER BY created_at`,
        )
        .all(...threadIds),
    );
    return rows.map(({ thread_id, status, request_json: request, plan_json: plan }) => ({
      threadId: thread_id,
      runId: request.runId,
      messageId: request.messageId,
      phase: request.phase,
      text: request.text,
      status,
      context: plan
        .flatMap((entry) =>
          entry.items.map((item) =>
            block(entry.pluginId, entry.contributorId, item.localId, item.text),
          ),
        )
        .join("\n\n"),
    }));
  } finally {
    database.close();
  }
}

/** Compares each accepted plan with the input the provider reported for the same message. */
export function checkContextDeliveries(
  expected: ReadonlyArray<ExpectedInput>,
  accepted: ReturnType<typeof readContextDeliveries>,
) {
  NodeAssert.equal(accepted.length, expected.length, "Each input has one context plan.");
  for (const { messageText, text, ...input } of expected) {
    const plan = accepted.find((entry) => entry.messageId === input.messageId);
    NodeAssert.ok(plan, `A context plan exists for ${input.messageId}.`);
    const { text: original, ...delivery } = plan;
    NodeAssert.deepEqual(delivery, { ...input, status: "accepted" });
    if (text !== undefined) NodeAssert.equal(original, text, "The plan saw the original text.");
    NodeAssert.ok(messageText.endsWith(original), "The provider got the original text unchanged.");
  }
}
