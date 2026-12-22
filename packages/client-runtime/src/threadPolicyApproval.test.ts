import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { ChatAttachmentId, ComposerContextId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pendingPolicyApproval as approval,
  policyApprovalResponseRequest as request,
} from "./rpc/testkit/threadPolicyClient.ts";
import {
  hasPendingPolicyApproval,
  heldApprovalMessageDisplay,
  heldMessageMissingFromDraft,
  threadPolicyApprovalDisplay,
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

  it("finds only the parts of a held message a draft no longer has", () => {
    const file = { name: "notes.txt", mimeType: "text/plain", sizeBytes: 5 };
    const chip = "[notes.txt](t3-context://v1/file/held-file)";
    const copyChip = "[notes.txt](t3-context://v1/file/copy)";
    const message = {
      text: `Read ${chip} first`,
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
    const copy = { ...file, id: "copy" };
    const missing = (text: string, attachments = [copy]) =>
      heldMessageMissingFromDraft(message, { text, attachments });

    // Restored, with text typed on either side since.
    for (const text of [`Read ${copyChip} first`, `Typed before\n\nRead ${copyChip} first. More`])
      expect(missing(text)).toEqual({ text: "", held: [copy], complete: true });
    // Sent or cleared.
    expect(missing("", [])).toEqual({ text: message.text, held: [undefined], complete: false });
    // Only the words or only the file cleared, or another file of that name.
    expect(missing("")).toEqual({ text: message.text, held: [copy], complete: false });
    expect(missing("Read first", [])).toEqual({ text: chip, held: [undefined], complete: false });
    expect(missing("Read first", [{ ...copy, sizeBytes: 6 }]).complete).toBe(false);
    // A short message is not found inside a longer word.
    const short = { text: "ok", attachments: [] };
    expect(heldMessageMissingFromDraft(short, { text: "looks", attachments: [] }).text).toBe("ok");
    // One file in the draft stands for one of the message's.
    const twice = { ...message, attachments: [...message.attachments, ...message.attachments] };
    expect(
      heldMessageMissingFromDraft(twice, { text: "Read first", attachments: [copy] }).held,
    ).toEqual([copy, undefined]);
  });
});
