import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ThreadId,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  importAttachment: vi.fn(),
  merge: vi.fn(),
  remove: vi.fn(),
  held: [] as unknown[],
}));
vi.mock("../lib/composerContextClipboard", () => ({ importAttachment: mocks.importAttachment }));
vi.mock("../lib/composerImages", () => ({
  removePersistedComposerAttachmentFile: mocks.remove,
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "fresh" }));
vi.mock("./use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  getComposerDraftSnapshot: () => ({ attachments: mocks.held }),
  mergeComposerDraftContent: mocks.merge,
}));

import { restoreHeldMessage } from "./restore-held-message";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
const record = {
  ...file,
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make("held-file"),
  label: "notes.txt",
  attachmentId: "held-notes",
};
const message: ThreadPolicyApprovalMessage = {
  createdBy: "user",
  text: `Read ${formatComposerContextReference(record)} first`,
  context: { version: 1, records: [record] },
  attachments: [{ ...file, type: "file", id: ChatAttachmentId.make("held-notes") }],
};
const copy = { ...file, type: "file", id: "copy", fileUri: "file:///copy.txt" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.held = [];
  mocks.importAttachment.mockResolvedValue(copy);
  mocks.remove.mockResolvedValue(undefined);
});

it("adds the held text and its own attachment copies to the thread's draft", async () => {
  await restoreHeldMessage({ environmentId, threadId, message });
  expect(mocks.merge).toHaveBeenCalledOnce();
  const [draftKey, content] = mocks.merge.mock.lastCall!;
  expect(draftKey).toBe("env:thread");
  expect(content.text).toBe("Read [notes.txt](t3-context://v1/file/fresh) first");
  expect(content.context).toMatchObject([{ contextId: "fresh", attachmentId: "copy" }]);
  expect(content.attachments).toEqual([copy]);
});

it("leaves the draft alone and removes its copies when they do not fit or cannot be read", async () => {
  mocks.held = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, () => ({}));
  await expect(restoreHeldMessage({ environmentId, threadId, message })).rejects.toThrow(
    "Make room",
  );
  mocks.held = [];
  mocks.importAttachment.mockResolvedValueOnce(copy).mockRejectedValueOnce(new Error("gone"));
  await expect(
    restoreHeldMessage({
      environmentId,
      threadId,
      message: { ...message, attachments: [...message.attachments, ...message.attachments] },
    }),
  ).rejects.toThrow("gone");
  expect(mocks.remove.mock.calls).toEqual([["file:///copy.txt"], ["file:///copy.txt"]]);
  expect(mocks.merge).not.toHaveBeenCalled();
});
