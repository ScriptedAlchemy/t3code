import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ThreadPolicyOperationError,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type UserInputAttachments,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
} from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as PolicyApproval from "./PolicyApproval.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

const NOW = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");

const answeredRespondEvents = (input: {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly attachmentsByQuestionId: UserInputAttachments;
}): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId: null,
    event: {
      id: EventId.make("evt-recorded-answer"),
      type: "turn-item.updated",
      threadId: input.threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make("item-recorded-answer"),
        type: "user_input_request",
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: NOW,
        updatedAt: NOW,
        requestId: RuntimeRequestId.make(input.requestId),
        questions: [],
        questionAnswer: {
          requestId: input.requestId,
          answers: {},
          attachmentsByQuestionId: input.attachmentsByQuestionId,
        },
      },
    },
  },
];

const pendingApprovalEvents = (
  threadId: ThreadId,
  commandId: CommandId,
  sourceCommandId = commandId,
): OrchestrationV2StoredEvent[] => [
  {
    sequence: 1,
    commandId,
    event: {
      id: EventId.make(`event-approval-${threadId}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: NOW,
      payload: {
        id: TurnItemId.make(`notice-approval-${threadId}`),
        type: "system_notice",
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: NOW,
        completedAt: NOW,
        updatedAt: NOW,
        message: "Review the uploaded image.",
        policyApproval: {
          id: `approval-${threadId}`,
          scope: {
            environmentId: EnvironmentId.make("approval-environment"),
            projectId: ProjectId.make("approval-project"),
            threadId,
          },
          sourceCommandId,
          digest: "approval-digest",
          binding: BUILTIN_CHAT_POLICY_BINDING,
          summary: "Review the uploaded image.",
          requestedAt: "2026-09-13T00:00:00.000Z",
          expiresAt: "2026-09-13T01:00:00.000Z",
          status: "pending",
        },
      },
    },
  },
];

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("leaves an async answer's text alone so its files travel as message attachments", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const threadId = ThreadId.make("thread-async-answer");
    const requestId = RuntimeRequestId.make("request-async");
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-async"),
      threadId,
      requestId,
      answers: { q: "" },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: layerFailingDispatchHandler(captured),
          getThreadRecords: () =>
            Effect.succeed({
              runtimeRequests: [
                {
                  id: requestId,
                  nodeId: null,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: NOW,
                  resolvedAt: null,
                },
              ],
            } as unknown as Effect.Success<
              ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
            >),
        }),
      ),
      Effect.result,
    );
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    if (command.type !== "runtime-request.respond") throw new Error("expected a response");
    expect(command.answers).toEqual({ q: "" });
    expect(command.attachmentsByQuestionId?.q).toHaveLength(1);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when the command was already rejected", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-rejected"),
      threadId: ThreadId.make("thread-rejected"),
      requestId: RuntimeRequestId.make("request-rejected"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "rejected earlier",
              }),
            ),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Failure");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-rejected-"),
      ),
    ).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("releases claimed copies when dispatch replays an earlier accepted response", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-replay");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const earlierAttachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("thread-replay-00000000-0000-4000-8000-0000000000aa"),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`),
      new Uint8Array([4, 4, 4]),
    );
    const storedEvents = answeredRespondEvents({
      threadId,
      requestId: "request-replay",
      attachmentsByQuestionId: { q: [earlierAttachment] },
    });
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-replay"),
      threadId,
      requestId: RuntimeRequestId.make("request-replay"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents }),
        }),
      ),
      Effect.result,
    );
    expect(result._tag).toBe("Success");
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-replay-"),
      ),
    ).toEqual([`${earlierAttachment.id}.png`]);
    expect(
      NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${earlierAttachment.id}.png`)),
    ).toEqual(Buffer.from([4, 4, 4]));
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains approval uploads only for a newly committed matching source command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    for (const [matching, replayed, conflict] of [
      [true, false, false],
      [false, false, false],
      [true, true, false],
      [true, false, true],
    ] as const) {
      const threadId = ThreadId.make(`thread-approval-${matching}-${replayed}-${conflict}`);
      const commandId = CommandId.make(`message-approval-${matching}-${replayed}-${conflict}`);
      const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
      const pendingPath = NodePath.join(config.attachmentsDir, `${pendingId}.png`);
      NodeFS.writeFileSync(pendingPath, new Uint8Array([1, 2, 3]));
      const storedEvents = pendingApprovalEvents(
        threadId,
        commandId,
        matching ? commandId : CommandId.make("unrelated-command"),
      );
      const captured: OrchestrationV2ServerCommand[] = [];
      const result = yield* dispatchCommand({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make(`message-approval-${matching}`),
        text: "Review this image.",
        attachments: [
          { type: "image", id: pendingId, name: "screen.png", mimeType: "image/png", sizeBytes: 3 },
        ],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            hasReceipt: () => Effect.succeed(false),
            dispatch: (command) => {
              captured.push(command);
              if (conflict)
                return Effect.fail(new ThreadPolicyOperationError({ code: "command-conflict" }));
              return Effect.succeed({
                sequence: 1,
                storedEvents,
                ...(replayed ? { replayed: true as const } : {}),
              });
            },
          }),
        ),
        Effect.result,
      );
      expect(result._tag).toBe(conflict ? "Failure" : "Success");
      const command = captured[0];
      if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
      expect(command.attachments).toHaveLength(1);
      const attachment = command.attachments![0]!;
      expect(attachment.id).not.toBe(pendingId);
      const claimedPath = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      expect(claimedPath).not.toBeNull();
      expect(NodeFS.existsSync(claimedPath!)).toBe(matching && !replayed && !conflict);
      if (matching && !replayed && !conflict)
        expect(NodeFS.readFileSync(claimedPath!)).toEqual(Buffer.from([1, 2, 3]));
      expect(NodeFS.existsSync(pendingPath)).toBe(true);
    }
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("recovers a lost approval source response without reclaiming its original upload", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const pendingPath = NodePath.join(config.attachmentsDir, `${pendingId}.png`);
    NodeFS.writeFileSync(pendingPath, new Uint8Array([1, 2, 3]));
    const threadId = ThreadId.make("thread-approval-source-retry");
    const command = {
      type: "message.dispatch" as const,
      commandId: CommandId.make("approval-source-retry"),
      threadId,
      messageId: MessageId.make("approval-source-retry"),
      text: "Review this image.",
      attachments: [
        {
          type: "image" as const,
          id: pendingId,
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        },
      ],
      dispatchMode: { type: "queue_after_active" as const },
      createdBy: "user" as const,
      creationSource: "web" as const,
    };
    const original = {
      ...command,
      attachments: command.attachments.map((attachment) => ({ ...attachment })),
    };
    const fingerprint = PolicyApproval.sourceFingerprint(original);
    const receipt = {
      sequence: 1,
      storedEvents: pendingApprovalEvents(threadId, command.commandId),
    };
    const readingReceipt = yield* Deferred.make<void>();
    const releaseReceiptRead = yield* Deferred.make<void>();
    const fingerprints: Array<string | undefined> = [];
    const captured: OrchestrationV2ServerCommand[] = [];
    let accepted = false;
    const layer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      hasReceipt: () =>
        accepted
          ? Effect.succeed(true)
          : Deferred.succeed(readingReceipt, undefined).pipe(
              Effect.andThen(Deferred.await(releaseReceiptRead)),
              Effect.as(false),
            ),
      dispatch: (dispatched) =>
        Effect.gen(function* () {
          captured.push(dispatched);
          const source = yield* PolicyApproval.SourceFingerprint;
          fingerprints.push(source);
          if (accepted) {
            if (source !== fingerprint)
              return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
            return { ...receipt, replayed: true as const };
          }
          accepted = true;
          return yield* new OrchestratorDispatchError({
            commandId: dispatched.commandId,
            commandType: dispatched.type,
            cause: "The source committed but its response was lost.",
          });
        }),
    });
    const first = yield* dispatchCommand(command).pipe(
      Effect.provide(layer),
      Effect.result,
      Effect.forkChild,
    );
    yield* Deferred.await(readingReceipt);
    // The fingerprint and claimed command must use the same snapshot across the receipt await.
    command.text = "Changed after sending.";
    command.attachments[0]!.id = ChatAttachmentId.make("pending-mutated-upload");
    yield* Deferred.succeed(releaseReceiptRead, undefined);
    expect((yield* Fiber.join(first))._tag).toBe("Failure");
    expect(captured[0]).toMatchObject({ text: original.text });
    expect(fingerprints).toEqual([fingerprint]);
    const claimedFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith(`${threadId}-`),
    );
    expect(claimedFiles).toHaveLength(1);
    const claimedPath = NodePath.join(config.attachmentsDir, claimedFiles[0]!);
    expect(NodeFS.readFileSync(claimedPath)).toEqual(Buffer.from([1, 2, 3]));
    // A pending-upload sweep cannot prevent recovery of a previously committed source.
    NodeFS.rmSync(pendingPath);
    expect(yield* dispatchCommand(original).pipe(Effect.provide(layer))).toEqual({
      ...receipt,
      replayed: true,
    });
    expect(captured[1]).toEqual(original);
    expect(fingerprints).toEqual([fingerprint, fingerprint]);
    const changed = { ...original, text: "A different source request." };
    expect(yield* dispatchCommand(changed).pipe(Effect.provide(layer), Effect.flip)).toMatchObject({
      code: "command-conflict",
    });
    expect(fingerprints[2]).not.toBe(fingerprint);
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) => entry.startsWith(`${threadId}-`)),
    ).toEqual(claimedFiles);
    expect(NodeFS.readFileSync(claimedPath)).toEqual(Buffer.from([1, 2, 3]));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retried response re-claims the preserved pending uploads", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const threadId = ThreadId.make("thread-retry");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    const lateId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const command: OrchestrationV2Command = {
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-retry"),
      threadId,
      requestId: RuntimeRequestId.make("request-retry"),
      answers: { q1: ["one"], q2: ["two"] },
      attachmentsByQuestionId: {
        q1: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
        q2: [
          {
            type: "image",
            id: lateId,
            name: "late.png",
            mimeType: "image/png",
            sizeBytes: 2,
          },
        ],
      },
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    const first = yield* dispatchCommand(command).pipe(
      Effect.provide(layerFailingDispatch(captured)),
      Effect.result,
    );
    expect(first._tag).toBe("Failure");
    expect(captured).toHaveLength(0);

    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${lateId}.png`),
      new Uint8Array([7, 7]),
    );
    const retry = yield* dispatchCommand(command).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: noPendingRuntimeRequests,
          dispatch: (dispatched) => {
            captured.push(dispatched);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
      ),
      Effect.result,
    );
    expect(retry._tag).toBe("Success");
    const dispatched = captured[0]!;
    expect(dispatched.type).toBe("runtime-request.respond");
    if (dispatched.type !== "runtime-request.respond") return;
    for (const attachment of [
      ...(dispatched.attachmentsByQuestionId?.q1 ?? []),
      ...(dispatched.attachmentsByQuestionId?.q2 ?? []),
    ]) {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      expect(path).not.toBeNull();
      expect(NodeFS.existsSync(path!)).toBe(true);
    }
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith("thread-retry-"),
      ),
    ).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];
    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      hasReceipt: () => Effect.succeed(false),
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed({
          projection: {
            thread: {
              guestShare: {
                messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
              },
            },
          },
        } as unknown as Effect.Success<
          ReturnType<
            ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshotWindow"]
          >
        >),
    });
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("refuses a queued edit that keeps a file another edit already deleted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const storedFile = (name: string) => ({
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-queued-edit")!),
      name,
      mimeType: "image/png",
      sizeBytes: 3,
    });
    const kept = storedFile("kept.png");
    const deleted = storedFile("deleted.png");
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${kept.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const edit = (attachments: ReadonlyArray<typeof kept>) =>
      dispatchCommand({
        type: "queued-run.edit",
        commandId: CommandId.make(`queued-edit-${attachments.length}`),
        threadId: ThreadId.make("thread-queued-edit"),
        runId: RunId.make("run-queued-edit"),
        text: "Edited from a stale view.",
        attachments,
      }).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) =>
              Effect.succeed(captured.some((command) => command.commandId === commandId)),
          }),
        ),
        Effect.result,
      );

    yield* edit([kept]);
    expect(captured).toHaveLength(1);
    const result = yield* edit([kept, deleted]);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    // A retry of the accepted edit replays its receipt even after a later cleanup removed its file.
    NodeFS.rmSync(NodePath.join(config.attachmentsDir, `${kept.id}.png`));
    yield* edit([kept]);
    expect(captured).toHaveLength(2);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    // The edit omits `attachments`, as an older client's does, so the queued ones stay.
    const edit = (run: string, managesProviders: boolean) =>
      dispatchCommand(
        {
          type: "queued-run.edit",
          commandId: CommandId.make(`edit-${run}-${managesProviders}`),
          threadId,
          runId: RunId.make(run),
          text: " /LOGOUT ",
        },
        { managesProviders },
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadRecords: () =>
              Effect.succeed({
                runs: ["attached", "bare"].map((id) => ({
                  id: RunId.make(id),
                  status: "queued",
                  userMessageId: MessageId.make(id),
                })),
              } as never),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

    expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
    expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
    expect(captured).toEqual([]);
    yield* edit("attached", false);
    yield* edit("bare", true);
    // A retry of an accepted edit reaches its receipt after its run left the queue.
    yield* edit("replayed", false);
    // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
    expect(captured).toMatchObject([
      { runId: "attached", attachments: [image] },
      { runId: "bare" },
      { runId: "replayed" },
    ]);
    expect(captured[1]).not.toHaveProperty("attachments");
    expect(captured[2]).not.toHaveProperty("attachments");
  }).pipe(Effect.provide(layerIntakeTest)),
);
