import { appAtomRegistry } from "./atom-registry";
import * as atomRegistry from "./atom-registry" with { rstest: "importActual" };
import * as threadOutboxManager2 from "./thread-outbox-manager" with { rstest: "importActual" };
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

const harness = rs.hoisted(() => ({
  cleanup: rs.fn(),
  clearDraft: rs.fn<typeof import("./use-composer-drafts").clearComposerDraft>(),
  flushDrafts: rs.fn<typeof import("./use-composer-drafts").flushComposerDrafts>(async () => {}),
  waitForDrafts: rs.fn<typeof import("./use-composer-drafts").waitForComposerDraftsLoaded>(
    async () => {},
  ),
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
}));

rs.mock("./atom-registry", () => atomRegistry);
rs.mock("./thread-outbox", () => {
  harness.manager = threadOutboxManager2.createThreadOutboxManager({
    registry: atomRegistry.appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => undefined,
      remove: async () => undefined,
    },
  });
  return { threadOutboxManager: harness.manager };
});

rs.mock("./use-composer-drafts", () => {
  const original = actualUseComposerDrafts;
  return {
    ...original,
    clearComposerDraft: harness.clearDraft,
    flushComposerDrafts: harness.flushDrafts,
    scheduleUnusedComposerAttachmentCleanup: harness.cleanup,
    waitForComposerDraftsLoaded: harness.waitForDrafts,
  };
});

import { clearThreadOutboxEnvironment } from "./thread-outbox-removal";
import type { QueuedThreadMessage } from "./thread-outbox-model";
import { composerDraftsAtom } from "./use-composer-drafts";
import * as actualUseComposerDrafts from "./use-composer-drafts" with { rstest: "importActual" };

function queuedMessage(input: {
  readonly environmentId: string;
  readonly messageId: string;
  readonly fileUri: string;
  readonly creation?: true;
}): QueuedThreadMessage {
  return {
    environmentId: EnvironmentId.make(input.environmentId),
    threadId: ThreadId.make(`thread-${input.messageId}`),
    messageId: MessageId.make(input.messageId),
    commandId: CommandId.make(`command-${input.messageId}`),
    text: "Review the report",
    attachments: [
      {
        id: `file-${input.messageId}`,
        type: "file",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: input.fileUri,
      },
    ],
    ...(input.creation
      ? {
          creation: {
            projectId: ProjectId.make(`project-${input.messageId}`),
            workspaceMode: "local" as const,
            branch: null,
            worktreePath: null,
          },
        }
      : {}),
    createdAt: "2026-08-24T12:00:00.000Z",
  };
}

afterEach(() => {
  appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  appAtomRegistry.set(composerDraftsAtom, {});
  harness.cleanup.mockClear();
  harness.clearDraft.mockClear();
  harness.flushDrafts.mockReset();
  harness.flushDrafts.mockResolvedValue(undefined);
  harness.waitForDrafts.mockReset();
  harness.waitForDrafts.mockResolvedValue(undefined);
});

describe("thread outbox removal", () => {
  it("releases only the cleared environment's queued attachment files", async () => {
    const cleared = queuedMessage({
      environmentId: "environment-1",
      messageId: "message-cleared",
      fileUri: "file:///documents/t3-composer-attachments/cleared.pdf",
    });
    const kept = queuedMessage({
      environmentId: "environment-2",
      messageId: "message-kept",
      fileUri: "file:///documents/t3-composer-attachments/kept.pdf",
    });
    await harness.manager.enqueue(cleared);
    await harness.manager.enqueue(kept);

    await clearThreadOutboxEnvironment(cleared.environmentId);

    expect(harness.cleanup).toHaveBeenCalledExactlyOnceWith(cleared.attachments);
    const remaining = Object.values(
      appAtomRegistry.get(harness.manager.queuedMessagesByThreadKeyAtom),
    ).flat();
    expect(remaining.map((message) => message.messageId)).toEqual([kept.messageId]);
  });
});
