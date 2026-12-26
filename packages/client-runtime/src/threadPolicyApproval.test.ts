import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { describe, expect, it } from "@rstest/core";

import {
  pendingPolicyApproval as approval,
  policyApprovalResponseRequest as request,
} from "./rpc/testkit/threadPolicyClient.ts";
import {
  hasPendingPolicyApproval,
  heldApprovalMessageDisplay,
  heldMessageMissingFromDraft,
  threadPolicyApprovalDisplay,
  withoutDeletedMessages,
} from "./threadPolicyApproval.ts";

describe("host approval presentation", () => {
  it("keeps inherited and unauthorized notices readable without response actions", () => {
    const authorized = threadPolicyApprovalDisplay({
      approval,
      state: null,
      local: true,
      permitted: true,
    });
    expect(authorized.canRespond).toBe(true);
    expect(authorized.canRecover).toBe(false);
    expect(authorized.canRetry).toBe(false);
    for (const [local, permitted] of [
      [false, true],
      [true, false],
    ] as const) {
      const display = threadPolicyApprovalDisplay({ approval, state: null, local, permitted });
      expect(display.approval.summary).toBe(approval.summary);
      expect(display.canRespond).toBe(false);
      expect(display.canRecover).toBe(false);
      expect(display.message).not.toBeNull();
    }
  });

  it("offers only recovery while an exact response is uncertain", () => {
    const display = threadPolicyApprovalDisplay({
      approval,
      state: { phase: "uncertain", request },
      local: true,
      permitted: true,
    });
    expect(display.canRespond).toBe(false);
    expect(display.canRecover).toBe(true);
    expect(display.canRetry).toBe(false);
    expect(display.approval.status).toBe("pending");
  });

  it("offers an explicit retry of the retained response only after a successful missing recovery", () => {
    const state = { phase: "missing" as const, request };
    const display = threadPolicyApprovalDisplay({ approval, state, local: true, permitted: true });
    expect(display.canRespond).toBe(false);
    expect(display.canRecover).toBe(true);
    expect(display.canRetry).toBe(true);
    const ambiguous = threadPolicyApprovalDisplay({
      approval,
      state: { phase: "uncertain", request },
      local: true,
      permitted: true,
    });
    expect(ambiguous.canRetry).toBe(false);
  });

  it("uses the terminal core notice after another device resolves or Stop cancels a request", () => {
    for (const status of ["approved", "declined", "expired", "cancelled", "stale"] as const) {
      const display = threadPolicyApprovalDisplay({
        approval: { ...approval, status },
        state: { phase: "uncertain", request },
        local: true,
        permitted: true,
      });
      expect(display.approval.status).toBe(status);
      expect(display.pending).toBe(false);
      expect(display.canRespond).toBe(false);
      expect(display.canRecover).toBe(false);
    }
  });

  it("shows a confirmed receipt while the subscription catches up and preserves a newer notice", () => {
    const state = {
      phase: "resolved" as const,
      request,
      result: {
        commandId: request.commandId,
        sequence: 7,
        approval: { ...approval, status: "declined" as const },
      },
    };
    expect(
      threadPolicyApprovalDisplay({ approval, state, local: true, permitted: true }).approval
        .status,
    ).toBe("declined");
    expect(
      threadPolicyApprovalDisplay({
        approval: { ...approval, status: "cancelled" },
        state,
        local: true,
        permitted: true,
      }).approval.status,
    ).toBe("cancelled");
  });
});

describe("held approval message", () => {
  const display = (
    status: typeof approval.status,
    access: { local?: boolean; permitted?: boolean },
  ) =>
    threadPolicyApprovalDisplay({
      approval: { ...approval, status },
      state: null,
      local: true,
      permitted: true,
      ...access,
    });

  it("offers a message back only after its approval ends unsent, to someone who may send it", () => {
    for (const status of ["declined", "expired", "cancelled", "stale"] as const) {
      expect(display(status, {})).toMatchObject({ showsHeldMessage: true, endedUnsent: true });
      expect(display(status, { local: false }).endedUnsent).toBe(false);
      expect(display(status, { permitted: false }).endedUnsent).toBe(false);
    }
    expect(display("pending", {})).toMatchObject({ showsHeldMessage: true, endedUnsent: false });
    expect(display("approved", {})).toMatchObject({ showsHeldMessage: false, endedUnsent: false });
  });

  it("names context chips and hides the stand-in text of an attachment-only message", () => {
    const message = { createdBy: "user" as const, attachments: [] };
    expect(
      heldApprovalMessageDisplay({
        ...message,
        text: "Read [notes.txt](t3-context://v1/file/held-file) first",
      }),
    ).toEqual({ text: "Read notes.txt first", attachmentNames: [], restorable: true });
    expect(
      heldApprovalMessageDisplay({ ...message, text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT }).text,
    ).toBe("");
    expect(
      heldApprovalMessageDisplay({ ...message, createdBy: "agent", text: "Go on" }).restorable,
    ).toBe(false);
  });

  it("warns about a reset only while an approval is waiting", () => {
    const notice = (status: typeof approval.status) =>
      ({ type: "system_notice", policyApproval: { ...approval, status } }) as never;
    expect(hasPendingPolicyApproval(undefined)).toBe(false);
    expect(hasPendingPolicyApproval([notice("declined")])).toBe(false);
    expect(hasPendingPolicyApproval([notice("declined"), notice("pending")])).toBe(true);
  });

  describe("restoring into a draft", () => {
    const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
    const chip = (id: string) => `[notes.txt](t3-context://v1/file/${id})`;
    const plain = (text: string, approvalId = "approval") => ({
      approvalId,
      text,
      attachments: [],
    });
    const message = {
      approvalId: "approval",
      text: `Read ${chip("held-file")} first`,
      attachments: [{ ...file, type: "file" as const, id: ChatAttachmentId.make("held-notes") }],
      context: {
        version: 1 as const,
        records: [
          {
            ...file,
            version: 1 as const,
            kind: "file" as const,
            contextId: ComposerContextId.make("held-file"),
            label: "notes.txt",
            attachmentId: "held-notes",
          },
        ],
      },
    };
    const placed = { text: `Read ${chip("copy")} first`, attachmentIds: ["copy"] };
    const restoredMessages = [
      heldMessageMissingFromDraft(message, { text: "", attachments: [] }).restoredBy(placed),
    ];
    const copy = { id: "copy" };
    const missing = (text: string, attachments = [copy]) =>
      heldMessageMissingFromDraft(message, { text, attachments, restoredMessages });

    it("adds nothing while the draft still holds what this approval's restore placed", () => {
      for (const text of [placed.text, `Typed before\n\n${placed.text}\n\nTyped after`])
        expect(missing(text)).toMatchObject({ text: "", held: [copy], complete: true });
    });

    it("adds back only the parts that are gone", () => {
      expect(missing("", [])).toMatchObject({ text: message.text, held: [undefined] });
      expect(missing("")).toMatchObject({ text: message.text, held: [copy], complete: false });
      const fileGone = missing("Read first", []);
      expect(fileGone).toMatchObject({
        text: chip("held-file"),
        held: [undefined],
        complete: false,
      });
      // Even where no chip shows that the file is gone.
      const chipless = heldMessageMissingFromDraft(
        { ...message, text: "Read first", context: { version: 1, records: [] } },
        { text: "Read first", attachments: [], restoredMessages },
      );
      expect(chipless).toMatchObject({ text: "", held: [undefined], complete: false });
      // The words were not placed again, so the record still knows them.
      expect(fileGone.restoredBy({ text: chip("new"), attachmentIds: ["new"] })).toEqual({
        approvalId: "approval",
        text: placed.text,
        attachmentIds: ["new"],
      });
    });

    it("saves no restored words that were deleted, but still knows the files that stay", () => {
      const words = { approvalId: "words", text: "yes", attachmentIds: [] };
      const both = [...restoredMessages, words];
      expect(withoutDeletedMessages(both, `${placed.text}\n\nyes`)).toBe(both);
      expect(withoutDeletedMessages(both, "yes, later")).toEqual([
        { ...restoredMessages[0], text: null },
      ]);
      expect(
        heldMessageMissingFromDraft(message, {
          text: placed.text,
          attachments: [copy],
          restoredMessages: withoutDeletedMessages(both, ""),
        }),
      ).toMatchObject({ text: message.text, held: [copy], complete: false });
    });

    it("never takes other content for the message", () => {
      for (const [held, draft] of [
        ["yes", "yes, but wait until Friday"],
        ["ok", "Is it ok to merge this?"],
        ["1", "use version 1.5"],
        ["delete the branch", "Do not delete the branch"],
        ["continue", "continue"],
      ] as const) {
        const first = heldMessageMissingFromDraft(plain(held), { text: draft, attachments: [] });
        expect(first).toMatchObject({ text: held, complete: false });
        // Nor once it was restored and then deleted from beside that text.
        const again = heldMessageMissingFromDraft(plain(held), {
          text: held === draft ? "" : draft,
          attachments: [],
          restoredMessages: [first.restoredBy({ text: held, attachmentIds: [] })],
        });
        expect(again).toMatchObject({ text: held, complete: false });
      }
      // Another approval with the same words and an identical file.
      expect(
        heldMessageMissingFromDraft(
          { ...message, approvalId: "other" },
          { text: placed.text, attachments: [copy], restoredMessages },
        ),
      ).toMatchObject({ text: message.text, held: [undefined], complete: false });
    });
  });
});
