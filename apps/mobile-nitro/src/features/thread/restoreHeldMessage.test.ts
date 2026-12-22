import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ThreadId,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  copy: vi.fn(),
  discard: vi.fn(),
  restore: vi.fn(),
  queue: vi.fn(),
  held: [] as unknown[],
}));
vi.mock("../../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile: async () =>
      JSON.stringify({ version: 1, drafts: { "env:thread": { text: "Typed since" } } }),
    writeCacheFile: async () => {},
  }),
}));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../../i18n/messages.ts", () => ({ m: String }));
vi.mock("../../state/composerAttachments.ts", () => ({
  copySentAttachments: mocks.copy,
  discardAttachmentFiles: mocks.discard,
  readDraftAttachments: () => mocks.held,
  restoreDraftAttachments: mocks.restore,
  trackDraftImport: (_key: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("./Composer.tsx", () => ({ queueComposerDraft: mocks.queue }));

const { readComposerDraft } = await import("../../state/composerDrafts.ts");
const { restoreHeldMessage } = await import("./restoreHeldMessage.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
const fileRecord = {
  ...file,
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make("held-file"),
  label: "notes.txt",
  attachmentId: "held-notes",
};
const threadRecord = threadContextRecord(ref, "Release plan");
const message: ThreadPolicyApprovalMessage = {
  createdBy: "user",
  text: `Follow ${formatComposerContextReference(threadRecord)} ${formatComposerContextReference(fileRecord)}`,
  context: { version: 1, records: [threadRecord, fileRecord] },
  attachments: [{ ...file, type: "file", id: ChatAttachmentId.make("held-notes") }],
};
const copies = [{ id: "copy", path: "copy.txt" }];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.held = [];
  mocks.copy.mockResolvedValue(copies);
});

it("leaves the draft alone when the attachments do not fit", async () => {
  mocks.held = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, () => ({}));
  await expect(restoreHeldMessage(ref, message)).rejects.toThrow("Make room");
  expect(mocks.discard).toHaveBeenCalledWith(copies);
  expect(mocks.restore).not.toHaveBeenCalled();
  expect(readComposerDraft("env:thread").text).toBe("Typed since");
});

it("puts the text, its context and attachment copies in the draft and the open composer", async () => {
  await restoreHeldMessage(ref, message);
  expect(mocks.restore).toHaveBeenCalledWith("env:thread", ref.environmentId, copies);
  const draft = readComposerDraft("env:thread");
  // The strip lists the file, so only the thread keeps its chip.
  expect(draft.text).toBe(`Follow ${formatComposerContextReference(threadRecord)}\n\nTyped since`);
  expect(draft.records).toEqual([threadRecord]);
  expect(mocks.queue).toHaveBeenCalledWith(ref, draft.text, "append");
});
