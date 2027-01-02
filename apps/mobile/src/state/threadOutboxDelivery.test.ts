import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as effectOption from "effect/Option" with { rstest: "importActual" };
import * as threadOutboxManager2 from "./thread-outbox-manager" with { rstest: "importActual" };
import * as atomRegistry from "./atom-registry" with { rstest: "importActual" };
import {
  acknowledgedThreadMessagesAtom,
  pruneCaughtUpAcknowledgedThreadMessages,
} from "./acknowledged-thread-messages";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { editPendingThreadMessage } from "./edit-pending-thread-message";
import { beginQueuedRunEdit, queuedEditDraftKey } from "./queued-run-edit";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "effect-rstest";
import { afterEach, beforeEach, rs } from "@rstest/core";

const harness = rs.hoisted(() => ({
  canOperate: true,
  threadLinkMetadata: {} as Record<string, { readonly title: string; readonly projectId: null }>,
  threadState: null as unknown as import("effect/reactivity").Atom.Writable<{
    readonly data: import("effect/Option").Option<{
      readonly messages: ReadonlyArray<{ readonly id: string }>;
    }>;
    readonly sequence: number;
  }>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  removePersistedFile: rs.fn(async () => undefined),
  removeOutboxMessage: rs.fn(async (_message: QueuedThreadMessage) => undefined),
  prepareTurnAttachments: rs.fn<typeof import("../lib/attachmentUpload").prepareTurnAttachments>(),
  draftFile: (() => {
    let document = "";
    let writeError: Error | null = null;
    return {
      setDocument(value: unknown) {
        document = JSON.stringify(value);
      },
      setWriteError(error: Error | null) {
        writeError = error;
      },
      Directory: class {
        create() {}
      },
      File: class {
        exists = true;
        parentDirectory = null;

        create() {}

        moveSync() {}

        async text() {
          return document;
        }

        write(value: string) {
          if (writeError) {
            throw writeError;
          }
          document = value;
        }
      },
    };
  })(),
}));

rs.mock("./atom-registry", () => atomRegistry);
rs.mock("react-native", () => ({ Alert: { alert: rs.fn() } }));
rs.mock("../lib/launchSettled", () => ({ whenLaunchFresh: () => Promise.resolve() }));

rs.mock("expo-file-system", () => ({
  Directory: harness.draftFile.Directory,
  File: harness.draftFile.File,
  Paths: { document: "/documents" },
}));

rs.mock("../lib/composerImages", () => ({
  removePersistedComposerAttachmentFile: harness.removePersistedFile,
}));

rs.mock("../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000000",
}));

rs.mock("../lib/attachmentUpload", () => ({
  prepareTurnAttachments: harness.prepareTurnAttachments,
}));
rs.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: rs.fn() }));

rs.mock("./projects", () => ({ environmentProjects: {} }));

rs.mock("./workspace", () => ({ workspaceConnections: {} }));

rs.mock("./server", () => {
  const { Atom } = effectReactivity;
  return { serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(null)) } };
});

rs.mock("./git", () => ({ gitEnvironment: {} }));

rs.mock("./orchestration", () => {
  const { AsyncResult, Atom } = effectReactivity;
  return {
    orchestrationEnvironment: {
      threadLinkMetadata: () => Atom.make(() => AsyncResult.success(harness.threadLinkMetadata)),
    },
  };
});

rs.mock("./threads", () => {
  const { Atom } = effectReactivity;
  const Option = effectOption;
  harness.threadState = Atom.make({
    data: Option.none<{ readonly messages: ReadonlyArray<{ readonly id: string }> }>(),
    sequence: 0,
  }).pipe(Atom.keepAlive);
  return {
    threadEnvironment: {},
    environmentThreadDetails: { stateAtom: () => harness.threadState },
  };
});

rs.mock("./session", () => ({
  environmentSession: {},
  readEnvironmentScope: () => harness.canOperate,
  sessionHasScope: () => harness.canOperate,
}));

rs.mock("./use-thread-outbox", () => {
  const { Atom } = effectReactivity;
  return {
    editingQueuedMessageIdsAtom: Atom.make<Record<string, boolean>>({}).pipe(Atom.keepAlive),
    holdEditingQueuedMessage: () => {},
    releaseEditingQueuedMessage: () => {},
    dispatchingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    retryingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    threadOutboxShellStatusesAtom: Atom.make(new Map()),
  };
});

rs.mock("./thread-outbox", () => {
  const { createThreadOutboxManager } = threadOutboxManager2;
  const { appAtomRegistry } = atomRegistry;
  harness.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => undefined,
      remove: (message) => harness.removeOutboxMessage(message),
    },
  });
  const manager = harness.manager;
  return {
    threadOutboxManager: manager,
    flushThreadOutbox: async () => undefined,
    confirmThreadOutboxMessageQueued: (message: never) => manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: never, expectedRevision?: number) =>
      manager.update(message, expectedRevision),
    threadOutboxRevision: (messageId: never) => manager.revisionOf(messageId),
  };
});

import * as Option from "effect/Option";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import {
  contextWithReceipts,
  planPluginContextSend,
  pluginContextReceipts,
} from "@t3tools/client-runtime/pluginRuntime/composerContext";
import { ComposerContextId, type PluginContextRecord } from "@t3tools/contracts/composerContext";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as composerDrafts from "./use-composer-drafts";
import { recoverFailedThreadDraft } from "./recover-failed-thread-draft";
import { editingQueuedMessageIdsAtom } from "./use-thread-outbox";
import {
  completeQueuedMessageDelivery,
  recoverEditedCreationAfterDelivery,
  discardSentNewTaskDrafts,
  prepareQueuedMessageAttachments,
  restoreRejectedQueuedMessage,
} from "./threadOutboxDelivery";

function queuedMessage(input: {
  readonly messageId: string;
  readonly text: string;
  readonly fileUri?: string;
}): QueuedThreadMessage {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make(input.messageId),
    commandId: CommandId.make(`command-${input.messageId}`),
    text: input.text,
    attachments: input.fileUri
      ? [
          {
            id: `file-${input.messageId}`,
            type: "file",
            name: "report.pdf",
            mimeType: "application/pdf",
            sizeBytes: 42,
            fileUri: input.fileUri,
          },
        ]
      : [],
    createdAt: "2026-08-24T12:00:00.000Z",
  };
}

function remainingMessages(): ReadonlyArray<QueuedThreadMessage> {
  return Object.values(appAtomRegistry.get(harness.manager.queuedMessagesByThreadKeyAtom)).flat();
}

beforeEach(() => {
  appAtomRegistry.set(acknowledgedThreadMessagesAtom, []);
  appAtomRegistry.set(harness.threadState, { data: Option.none(), sequence: 0 });
  harness.canOperate = true;
  harness.draftFile.setDocument({ schemaVersion: 1, drafts: {} });
});

afterEach(() => {
  appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(composerDrafts.composerDraftsAtom, {});
  appAtomRegistry.set(composerDrafts.composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  appAtomRegistry.set(threadComposerErrorsAtom, {});
  harness.draftFile.setWriteError(null);
  harness.removePersistedFile.mockClear();
  harness.removeOutboxMessage.mockClear();
  harness.prepareTurnAttachments.mockReset();
});

describe("thread outbox attachment preparation", () => {
  it.effect("uses the known next revision after persisting uploaded references", () =>
    Effect.gen(function* () {
      const message = queuedMessage({
        messageId: "message-new-upload-revision",
        text: "upload this file",
        fileUri: "file:///documents/t3-composer-attachments/new.pdf",
      });
      const uploadedAttachments = message.attachments.map((attachment) =>
        attachment.type === "file"
          ? {
              ...attachment,
              uploadedAttachmentId: "pending-new-upload",
              uploadEnvironmentId: message.environmentId,
            }
          : attachment,
      );
      harness.prepareTurnAttachments.mockImplementationOnce((input) =>
        Effect.gen(function* () {
          expect(yield* input.persistUploadedReferences!(uploadedAttachments)).toBe("persisted");
          return {
            status: "ready",
            attachments: [],
            draftAttachments: uploadedAttachments,
            pendingAttachmentIds: ["pending-new-upload"],
          } as const;
        }),
      );
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const revision = harness.manager.revisionOf(message.messageId);

      const result = yield* prepareQueuedMessageAttachments(message);

      expect(result).toMatchObject({
        status: "ready",
        persistedMessage: { attachments: uploadedAttachments },
        deliveryRevision: revision + 1,
      });
      expect(harness.manager.revisionOf(message.messageId)).toBe(revision + 1);
    }),
  );

  it.effect("does not prepare a payload that was already replaced", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-stale-before-upload", text: "old" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const edited = { ...message, text: "new" };
      yield* Effect.promise(() => harness.manager.update(edited));

      expect(yield* prepareQueuedMessageAttachments(message)).toEqual({
        status: "abandoned",
      });
      expect(harness.prepareTurnAttachments).not.toHaveBeenCalled();
      expect(remainingMessages()).toEqual([edited]);
    }),
  );
});

describe("thread outbox drain delivery cleanup", () => {
  it("drops the draft a queued task was sent from when a kill left both on disk", async () => {
    const draft = { text: "Fix the build", attachments: [] };
    const other = { text: "Not sent yet", attachments: [] };
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      "new-task:sent": draft,
      "new-task:other": other,
    });
    await harness.manager.enqueue({
      ...queuedMessage({ messageId: "message-sent", text: draft.text }),
      sourceDraftKey: "new-task:sent",
    });

    await discardSentNewTaskDrafts();

    expect(appAtomRegistry.get(composerDrafts.composerDraftsAtom)).toEqual({
      "new-task:other": other,
    });
    expect(remainingMessages()).toHaveLength(1);
  });

  it.effect(
    "drops an acknowledged row once the open thread catches up, so a reload cannot resurrect it",
    () =>
      Effect.gen(function* () {
        const message = queuedMessage({ messageId: "paged-out-later", text: "Delivered" });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        yield* completeQueuedMessageDelivery(
          message,
          harness.manager.revisionOf(message.messageId),
          7,
        );

        pruneCaughtUpAcknowledgedThreadMessages(
          scopedThreadKey(message.environmentId, message.threadId),
          {
            sequence: 6,
            messages: [],
          },
        );
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([
          { ...message, sequence: 7 },
        ]);

        pruneCaughtUpAcknowledgedThreadMessages(
          scopedThreadKey(message.environmentId, message.threadId),
          {
            sequence: 7,
            messages: [],
          },
        );
        expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([]);
      }),
  );

  it.effect(
    "keeps an edited message and its files when delivery cleanup loses the revision race",
    () =>
      Effect.gen(function* () {
        const message = queuedMessage({
          messageId: "message-edited",
          text: "original",
          fileUri: "file:///documents/t3-composer-attachments/report.pdf",
        });
        yield* Effect.promise(() => harness.manager.enqueue(message));
        const deliveryRevision = harness.manager.revisionOf(message.messageId);
        const edited = { ...message, text: "edited while the turn delivered" };
        yield* Effect.promise(() => harness.manager.update(edited));

        expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
          "edited",
        );

        expect(remainingMessages()).toEqual([edited]);
        expect(harness.removePersistedFile).not.toHaveBeenCalled();
      }),
  );

  it.effect("removes the delivered message when no edit was accepted", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-clean", text: "hello" });
      yield* Effect.promise(() => harness.manager.enqueue(message));
      const deliveryRevision = harness.manager.revisionOf(message.messageId);

      expect(yield* completeQueuedMessageDelivery(message, deliveryRevision, undefined)).toBe(
        "removed",
      );

      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(acknowledgedThreadMessagesAtom)).toEqual([message]);
    }),
  );
});

describe("thread outbox recovery rollback", () => {
  it.effect.each(["edit pending", "queued run started", "creation delivered", "rejected"] as const)(
    "preserves a hidden side question's settings on recovery from %s",
    (source) =>
      Effect.gen(function* () {
        const message = {
          ...queuedMessage({ messageId: "recovered", text: "ordinary task" }),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "parent" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const key = scopedThreadKey(message.environmentId, message.threadId);
        const question = {
          text: "/side q",
          attachments: [],
          modelSelection: { ...message.modelSelection, model: "side" },
          runtimeMode: "approval-required",
          interactionMode: "plan",
        } as const;
        yield* Effect.promise(() => composerDrafts.waitForComposerDraftsLoaded());
        appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
          [key]: {
            text: "",
            attachments: [],
            sentSideMessages: [
              {
                status: "unconfirmed",
                draft: question,
                targetThreadId: ThreadId.make("side"),
                messageId: MessageId.make("question"),
                commandId: CommandId.make("send"),
                forkCommandId: CommandId.make("fork"),
              },
            ],
          },
        });
        if (source === "queued run started") {
          const runId = RunId.make("run");
          const runs = Atom.make<ReadonlyArray<{ id: RunId; status: string }>>([
            { id: runId, status: "queued" },
          ]);
          beginQueuedRunEdit(
            key,
            {
              runId,
              messageId: message.messageId,
              originalText: message.text,
              existingAttachments: [],
            },
            runs,
          );
          composerDrafts.updateComposerDraftSettings(queuedEditDraftKey(key, runId), {
            modelSelection: message.modelSelection,
          });
          appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
          yield* Effect.promise(() => composerDrafts.flushComposerDrafts());
        } else {
          yield* Effect.promise(() => harness.manager.enqueue(message));
          if (source === "edit pending")
            expect(yield* Effect.promise(() => editPendingThreadMessage(message))).toBe(true);
          else if (source === "creation delivered")
            yield* recoverEditedCreationAfterDelivery(message);
          else expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("restored");
        }
        expect(composerDrafts.getComposerDraftSnapshot(key)).toMatchObject({
          text: message.text,
          modelSelection: message.modelSelection,
          sentSideMessages: [{ draft: question }],
        });
      }),
  );

  it("reopens a rejected task with setup edits and every attachment, even above the send cap", async () => {
    const message = queuedMessage({ messageId: "failed-setup", text: "Original prompt" });
    const sourceKey = `${message.environmentId}:${message.threadId}`;
    const targetKey = "new-task:restored-failed-setup";
    const files = Array.from(
      { length: 10 },
      (_, index) =>
        queuedMessage({
          messageId: `attachment-${index}`,
          text: "",
          fileUri: `file:///file-${index}`,
        }).attachments[0]!,
    );
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
      [targetKey]: { text: message.text, attachments: files.slice(0, 8) },
      [sourceKey]: { text: "Please include tests", attachments: files.slice(8) },
    });
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot(targetKey)).toMatchObject({
      text: "Original prompt\n\nPlease include tests",
      attachments: files,
    });
    expect(composerDrafts.getComposerDraftSnapshot(sourceKey)).toMatchObject({
      text: "",
      attachments: [],
    });
    await recoverFailedThreadDraft(message);
    expect(composerDrafts.getComposerDraftSnapshot(targetKey).text).toBe(
      "Original prompt\n\nPlease include tests",
    );
  });

  it.effect("restores a rejected new task as its own draft for the project", () =>
    Effect.gen(function* () {
      const message: QueuedThreadMessage = {
        ...queuedMessage({ messageId: "message-creation-restore", text: "new task text" }),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        creation: {
          projectId: ProjectId.make("project-1"),
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      };
      yield* Effect.promise(() => harness.manager.enqueue(message));

      expect(yield* restoreRejectedQueuedMessage(message, "rejected by server")).toBe("restored");

      expect(
        composerDrafts.getComposerDraftSnapshot(`new-task:restored-${message.messageId}`),
      ).toMatchObject({
        text: message.text,
        attachments: message.attachments,
        modelSelection: message.modelSelection,
        project: {
          environmentId: message.environmentId,
          projectId: message.creation!.projectId,
          createdAt: message.createdAt,
        },
      });
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)).toEqual({});
      expect(
        appAtomRegistry.get(pendingThreadCreationOutcomesAtom)[
          `${message.environmentId}:${message.threadId}`
        ],
      ).toEqual({ kind: "failed", message, reason: "rejected by server" });
    }),
  );

  it.effect(
    "hands a rejected plugin-context send back with the draft's records, so it sends again",
    () =>
      Effect.gen(function* () {
        const scope = {
          environmentId: "environment-1",
          projectId: "project-1",
          threadId: "thread-1",
        };
        const pin = {
          codecId: "example/issues/issue",
          pluginId: "example/issues",
          releaseId: "r1",
          schemaVersion: 2,
          generation: "g1",
        };
        const record = {
          version: 1,
          kind: "plugin",
          contextId: ComposerContextId.make("ctx1"),
          label: "Issue 7",
          pluginId: "example/issues",
          codecId: "issue",
          schemaVersion: 2,
          required: true,
          scope,
          scopePolicy: "block",
          sources: [{ sourceId: "issue:7", sourceRevision: "r2" }],
          payload: "issue:7",
        } as unknown as PluginContextRecord;
        const text = `Fix ${formatComposerContextReference(record)}`;
        const draftContext = { version: 1 as const, records: [record] };
        // The send as the composer prepared it: the live codec's receipts went out in place of it.
        const plan = planPluginContextSend(scope, text, [record], [pin])!;
        const receipts = pluginContextReceipts(scope, plan, [
          { releaseId: "r1", text: "Body", sources: record.sources },
        ])!;
        const message: QueuedThreadMessage = {
          ...queuedMessage({ messageId: "message-plugin-context", text }),
          context: contextWithReceipts(draftContext, plan, receipts),
          draftContext,
        };
        const draftKey = `${message.environmentId}:${message.threadId}`;
        yield* Effect.promise(() => harness.manager.enqueue(message));

        expect(yield* restoreRejectedQueuedMessage(message, "rejected by server")).toBe("restored");

        // The composer has the draft's own record back, never the receipt that went out.
        const restored = composerDrafts.getComposerDraftSnapshot(draftKey);
        expect(restored.text).toBe(text);
        expect(restored.context?.records).toEqual([record]);
        // So the next send reads it through its codec again; a receipt could not be.
        expect(
          planPluginContextSend(scope, restored.text, restored.context!.records as never, [pin]),
        ).toEqual([{ record, pin }]);
        expect(planPluginContextSend(scope, text, receipts as never, [pin])).toBeNull();
      }),
  );

  it.effect("rolls a failed recovery merge back so the retry cannot duplicate the text", () =>
    Effect.gen(function* () {
      const message = queuedMessage({ messageId: "message-restore", text: "queued text" });
      const draftKey = `${message.environmentId}:${message.threadId}`;
      appAtomRegistry.set(composerDrafts.composerDraftsAtom, {
        [draftKey]: { text: "typed offline", attachments: [] },
      });
      yield* Effect.promise(() => harness.manager.enqueue(message));

      harness.draftFile.setWriteError(new Error("disk full"));
      expect(yield* restoreRejectedQueuedMessage(message, "too large")).toBe("retry");

      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe("typed offline");
      expect(remainingMessages()).toEqual([message]);

      harness.draftFile.setWriteError(null);
      expect(yield* restoreRejectedQueuedMessage(message, "too large")).toBe("restored");

      expect(composerDrafts.getComposerDraftSnapshot(draftKey).text).toBe(
        "typed offline\n\nqueued text",
      );
      expect(remainingMessages()).toEqual([]);
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[draftKey]?.message).toBe("too large");
    }),
  );
});
