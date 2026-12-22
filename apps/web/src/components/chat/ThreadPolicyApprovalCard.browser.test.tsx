import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pendingPolicyApproval } from "@t3tools/client-runtime/rpc/testkit/threadPolicyClient";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ThreadPolicyApproval,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ messageAtom: null as unknown, reads: 0 }));

vi.mock("../../state/threadPolicyApprovals", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    threadPolicyApprovals: {
      respond: { permissionAtom: () => Atom.make(true) },
      recover: { permissionAtom: () => Atom.make(true) },
      stateAtom: () => Atom.make(null),
      messageAtom: () => {
        state.reads++;
        return state.messageAtom;
      },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => undefined }));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readPreparedConnection: () => ({ httpBaseUrl: location.origin }) as never,
}));

import { useComposerDraftStore } from "../../composerDraftStore";
import { restoreHeldMessage } from "./chatViewSend";
import { ThreadPolicyApprovalCard } from "./ThreadPolicyApprovalCard";

const { environmentId, threadId } = pendingPolicyApproval.scope;
const threadRef = scopeThreadRef(environmentId, threadId);
const notes = {
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make("held-file"),
  label: "notes.txt",
  attachmentId: "held-notes",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
};
const held: ThreadPolicyApprovalMessage = {
  createdBy: "user",
  text: `Compare ${formatComposerContextReference(notes)} with the release plan.`,
  context: { version: 1, records: [notes] },
  attachments: [
    {
      type: "file",
      id: ChatAttachmentId.make("held-notes"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    },
  ],
};
const showMessage = (message: ThreadPolicyApprovalMessage) => {
  state.messageAtom = Atom.make(AsyncResult.success(message));
};
const restore = async (message: ThreadPolicyApprovalMessage) =>
  (
    await restoreHeldMessage({
      message,
      environmentId,
      draftTarget: threadRef,
      composerHasPendingAttachments: false,
      createAssetUrl: async () =>
        AsyncResult.success({ relativeUrl: "data:text/plain,hello", expiresAt: 0 }) as never,
    })
  ).error;
const card = (
  status: ThreadPolicyApproval["status"],
  onRestoreMessage?: (message: ThreadPolicyApprovalMessage) => Promise<string | null>,
) => (
  <ThreadPolicyApprovalCard
    environmentId={environmentId}
    threadId={threadId}
    approval={{ ...pendingPolicyApproval, status }}
    local
    onRestoreMessage={onRestoreMessage}
  />
);

beforeEach(() => {
  state.reads = 0;
  showMessage(held);
  useComposerDraftStore.getState().clearComposerContent(threadRef);
});

it("shows a waiting message and its attachments, without offering it back yet", async () => {
  await using screen = await render(card("pending", restore));
  const message = screen.getByRole("group", { name: "Held message" });
  await expect.element(message).toHaveTextContent("Compare notes.txt with the release plan.");
  await expect.element(message.getByRole("listitem")).toHaveTextContent("notes.txt");
  await expect
    .element(screen.getByRole("button", { name: "Put back in composer" }))
    .not.toBeInTheDocument();
});

it.each(["stale", "declined", "cancelled", "expired"] as const)(
  "puts a %s message and its attachments back after the current draft",
  async (status) => {
    useComposerDraftStore.getState().setPrompt(threadRef, "Typed since");
    await using screen = await render(card(status, restore));
    await screen.getByRole("button", { name: "Put back in composer" }).click();
    await vi.waitFor(() => {
      const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
      expect(draft?.files.map((file) => file.name)).toEqual(["notes.txt"]);
      expect(draft?.prompt).toMatch(/^Typed since\n\nCompare .+ with the release plan\.$/);
      // The chip points at the draft's own copy, not the attachment the approval owns.
      expect(draft?.prompt).not.toContain("held-file");
    });
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  },
);

it("keeps the draft and says why when an attachment cannot be read", async () => {
  useComposerDraftStore.getState().setPrompt(threadRef, "Typed since");
  await using screen = await render(
    card("declined", async (message) => {
      const result = await restoreHeldMessage({
        message,
        environmentId,
        draftTarget: threadRef,
        composerHasPendingAttachments: false,
        createAssetUrl: async () =>
          AsyncResult.failure(Cause.fail(new Error("Attachment is gone"))) as never,
      });
      return result.error;
    }),
  );
  await screen.getByRole("button", { name: "Put back in composer" }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Attachment is gone");
  const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
  expect(draft?.prompt).toBe("Typed since");
  expect(draft?.files).toEqual([]);
});

it("offers nothing to restore for an agent's message or where there is no composer", async () => {
  {
    await using screen = await render(card("declined"));
    await expect.element(screen.getByRole("group", { name: "Held message" })).toBeVisible();
    await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  }
  showMessage({ createdBy: "agent", text: "Continue the review.", attachments: [] });
  await using screen = await render(card("declined", restore));
  await expect.element(screen.getByText("Continue the review.")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("does not read an approved message, which the timeline already shows", async () => {
  await using screen = await render(card("approved", restore));
  await expect.element(screen.getByText(pendingPolicyApproval.summary)).toBeVisible();
  expect(state.reads).toBe(0);
});

it("keeps the summary when the message cannot be read", async () => {
  state.messageAtom = Atom.make(AsyncResult.failure(Cause.fail(new Error("forbidden"))));
  await using screen = await render(card("pending", restore));
  await expect.element(screen.getByText(pendingPolicyApproval.summary)).toBeVisible();
  await expect.element(screen.getByText("The message could not be loaded.")).toBeVisible();
});
