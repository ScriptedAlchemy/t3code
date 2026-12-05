import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  EnvironmentId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type PreviewAnnotationPayload,
} from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import type { ComposerIntent, ComposerSnapshot } from "@t3tools/plugin-api/ui";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  isComposerSubmissionBlocked,
  prepareComposerAnnotationSubmission,
  submitComposerDraft,
} from "./composerSubmission";

const assistantCitation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("source-environment"),
  threadId: ThreadId.make("source-thread"),
  messageId: MessageId.make("source-message"),
  text: "Keep the parser shared.",
  start: 0,
  end: 23,
  prefix: "",
  suffix: "",
};

const extensionSnapshot: ComposerSnapshot = Object.freeze({
  environmentId: "origin-environment",
  projectId: "project-a",
  threadId: "origin-thread",
  draftKey: "origin-draft",
  revision: 3,
  text: "Original draft",
  attachmentCount: 1,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
});

describe("submitComposerDraft", () => {
  it.each(["allow", "reject"] as const)(
    "prepares the final annotation reference once and retains its source when validators %s it",
    (decision) => {
      const annotation: PreviewAnnotationPayload = {
        id: "annotation-in-same-tick",
        pageUrl: "http://localhost:5173/",
        pageTitle: "Preview",
        comment: "Adjust spacing",
        elements: [],
        regions: [],
        strokes: [],
        styleChanges: [],
        screenshot: null,
        createdAt: "2026-10-16T00:00:00.000Z",
      };
      const prepare = vi.fn((intent: ComposerIntent) => {
        expect(intent.snapshot.text).toContain("Original draft");
        expect(intent.snapshot.text).toContain("Adjust spacing");
        expect(intent.snapshot.text).toContain("preview-annotation");
        expect(intent.snapshot.attachmentCount).toBe(0);
        return {
          decision: "allow" as const,
          intent: {
            ...intent,
            snapshot: { ...intent.snapshot, text: `Prepared: ${intent.snapshot.text}` },
          },
          isCurrent: () => true,
          hasTransforms: true,
        };
      });
      const validate = vi.fn((intent: ComposerIntent) => {
        expect(intent.snapshot.text).toMatch(/^Prepared: Original draft/);
        expect(intent.snapshot.text).toContain("Adjust spacing");
        return decision === "reject"
          ? { decision: "reject" as const, message: "Review this annotation." }
          : { decision: "allow" as const };
      });
      const result = prepareComposerAnnotationSubmission({
        prompt: extensionSnapshot.text,
        annotation,
        attachmentCount: 0,
        extensionContexts: [],
        extension: { snapshot: extensionSnapshot, registry: { prepare, validate } },
      });

      expect(prepare).toHaveBeenCalledOnce();
      expect(validate).toHaveBeenCalledOnce();
      expect(result.sourcePrompt).toMatch(/^Original draft/);
      expect(result.sourcePrompt).toContain("Adjust spacing");
      expect(result.sourcePrompt).not.toContain("Prepared:");
      expect(extensionSnapshot.text).toBe("Original draft");
      expect(annotation.screenshot).toBeNull();
      if (decision === "reject") {
        expect(result.validationMessage).toBe("Review this annotation.");
        expect(result.prepared).toBeUndefined();
      } else {
        expect(result.validationMessage).toBeNull();
        expect(result.prepared?.source.text).toBe(result.sourcePrompt);
        expect(result.prepared?.intent.snapshot.text).toBe(`Prepared: ${result.sourcePrompt}`);
      }
    },
  );

  it.each(["allow", "reject"] as const)(
    "runs intent preparation once after images join the draft before validators %s it",
    (decision) => {
      const prepare = vi.fn((intent: ComposerIntent) => ({
        decision: "allow" as const,
        intent: {
          ...intent,
          snapshot: {
            ...intent.snapshot,
            text: `Prepared ${intent.snapshot.attachmentCount}: ${intent.snapshot.text}`,
          },
          dispatchMode: "queue" as const,
        },
        isCurrent: () => true,
        hasTransforms: true,
      }));
      const validate = vi.fn((intent: ComposerIntent) => {
        expect(intent.snapshot.attachmentCount).toBe(1);
        expect(intent.snapshot.text).toBe("Prepared 1: Original draft with image");
        return decision === "reject"
          ? { decision: "reject" as const, message: "Attachments need review." }
          : { decision: "allow" as const };
      });
      const onSend = vi.fn<Parameters<typeof submitComposerDraft>[0]["onSend"]>();
      const result = submitComposerDraft({
        prompt: extensionSnapshot.text,
        submissionTarget: "provider-turn",
        event: undefined,
        deferUntilAttachmentsReady: true,
        extension: {
          snapshot: { ...extensionSnapshot, attachmentCount: 0 },
          registry: { prepare, validate },
          dispatchMode: "auto",
        },
        onSend,
      });
      expect(result).toEqual({ validationMessage: null, didDispatch: true });
      expect(prepare).not.toHaveBeenCalled();
      expect(validate).not.toHaveBeenCalled();
      const deferred = onSend.mock.calls[0]?.[1];
      if (!deferred?.afterAttachments) throw new Error("The image hold needs a deferred intent.");

      const completed = deferred.afterAttachments({
        prompt: "Original draft with image",
        attachmentCount: 1,
        extensionContexts: [],
      });
      expect(prepare).toHaveBeenCalledOnce();
      expect(validate).toHaveBeenCalledOnce();
      expect(onSend).toHaveBeenCalledOnce();
      if (decision === "reject") {
        expect(completed).toEqual({
          validationMessage: "Attachments need review.",
          prepared: undefined,
        });
      } else {
        expect(completed.validationMessage).toBeNull();
        expect(completed.prepared).toMatchObject({
          source: { text: "Original draft with image", attachmentCount: 1 },
          intent: {
            snapshot: { text: "Prepared 1: Original draft with image", attachmentCount: 1 },
            dispatchMode: "queue",
          },
        });
        expect(completed.prepared?.afterAttachments).toBeUndefined();
      }
      expect(extensionSnapshot.text).toBe("Original draft");
    },
  );

  it("waits for final attachments when only validators are installed", () => {
    const validate = vi.fn((intent: ComposerIntent) =>
      intent.snapshot.attachmentCount > 0
        ? { decision: "reject" as const, message: "Attachments need review." }
        : { decision: "allow" as const },
    );
    const onSend = vi.fn<Parameters<typeof submitComposerDraft>[0]["onSend"]>();
    submitComposerDraft({
      prompt: extensionSnapshot.text,
      submissionTarget: "provider-turn",
      event: undefined,
      deferUntilAttachmentsReady: true,
      extension: {
        snapshot: { ...extensionSnapshot, attachmentCount: 0 },
        registry: { validate },
      },
      onSend,
    });
    expect(validate).not.toHaveBeenCalled();
    const deferred = onSend.mock.calls[0]?.[1];
    if (!deferred?.afterAttachments) throw new Error("The image hold needs a deferred intent.");
    expect(
      deferred.afterAttachments({
        prompt: extensionSnapshot.text,
        attachmentCount: 1,
        extensionContexts: [],
      }),
    ).toEqual({ validationMessage: "Attachments need review.", prepared: undefined });
    expect(validate).toHaveBeenCalledOnce();
  });

  it("prepares the outgoing intent before validation while retaining the source for restoration", () => {
    const validate = vi.fn((intent: ComposerIntent) => {
      expect(intent.snapshot.text).toBe("Prepared: Original draft");
      expect(intent.dispatchMode).toBe("queue");
      return { decision: "allow" as const };
    });
    const onSend = vi.fn();
    const isCurrent = () => true;
    const result = submitComposerDraft({
      prompt: extensionSnapshot.text,
      submissionTarget: "provider-turn",
      event: undefined,
      extension: {
        snapshot: extensionSnapshot,
        registry: {
          prepare: (intent) => ({
            decision: "allow",
            intent: {
              ...intent,
              snapshot: { ...intent.snapshot, text: "Prepared: Original draft" },
              dispatchMode: "queue",
            },
            isCurrent,
            hasTransforms: true,
          }),
          validate,
        },
      },
      onSend,
    });
    expect(result).toEqual({ validationMessage: null, didDispatch: true });
    expect(validate).toHaveBeenCalledOnce();
    expect(onSend).toHaveBeenCalledOnce();
    expect(onSend.mock.calls[0]?.[1]).toMatchObject({
      source: { text: "Original draft", revision: 3 },
      intent: { snapshot: { text: "Prepared: Original draft" }, dispatchMode: "queue" },
      isCurrent,
    });
    expect(extensionSnapshot.text).toBe("Original draft");
  });

  it("rejects a transformed intent when its generation changes during validation", () => {
    let current = true;
    const onSend = vi.fn();
    const result = submitComposerDraft({
      prompt: extensionSnapshot.text,
      submissionTarget: "provider-turn",
      event: undefined,
      extension: {
        snapshot: extensionSnapshot,
        registry: {
          prepare: (intent) => ({
            decision: "allow",
            intent,
            isCurrent: () => current,
            hasTransforms: true,
          }),
          validate: () => {
            current = false;
            return { decision: "allow" };
          },
        },
      },
      onSend,
    });
    expect(result.didDispatch).toBe(false);
    expect(result.validationMessage).toContain("changed before dispatch");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("keeps an oversized draft editable and sends a corrected follow-up", () => {
    let draft = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    let validationMessage: string | null = null;
    const dispatchedDrafts: string[] = [];
    const preventDefault = vi.fn();

    const submit = () => {
      const result = submitComposerDraft({
        prompt: draft,
        submissionTarget: "provider-turn",
        event: { preventDefault },
        onSend: () => {
          dispatchedDrafts.push(draft);
        },
      });
      validationMessage = result.validationMessage;
    };

    submit();

    expect(dispatchedDrafts).toEqual([]);
    expect(draft).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    expect(validationMessage).toBe(
      "Prompt is 1 character over the 120,000-character limit. Shorten or split it before sending.",
    );
    expect(preventDefault).toHaveBeenCalledOnce();

    draft = "Corrected prompt";
    submit();

    expect(dispatchedDrafts).toEqual(["Corrected prompt"]);
    expect(validationMessage).toBeNull();
  });

  it("blocks when appended context pushes the provider input over the shared limit", () => {
    const draft = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    const onSend = vi.fn();

    const result = submitComposerDraft({
      prompt: draft,
      providerInput: `${draft}\n\nTerminal context`,
      submissionTarget: "provider-turn",
      event: undefined,
      onSend,
    });

    expect(result).toEqual({
      validationMessage:
        "Prompt is 18 characters over the 120,000-character limit. Shorten or split it before sending.",
      didDispatch: false,
    });
    expect(draft).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    expect(onSend).not.toHaveBeenCalled();

    const correctedResult = submitComposerDraft({
      prompt: "Corrected prompt",
      providerInput: "Corrected prompt\n\nShort terminal context",
      submissionTarget: "provider-turn",
      event: undefined,
      onSend,
    });

    expect(correctedResult).toEqual({ validationMessage: null, didDispatch: true });
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("does not finish submission when the send boundary rejects composed provider input", () => {
    const preventDefault = vi.fn();

    const result = submitComposerDraft({
      prompt: "Sendable raw draft",
      submissionTarget: "provider-turn",
      event: { preventDefault },
      onSend: () => false,
    });

    expect(result).toEqual({ validationMessage: null, didDispatch: false });
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it.each(["draft", "composed provider input"])(
    "blocks a %s when citation expansion exceeds the shared limit",
    (source) => {
      const citation = serializeAssistantCitation(assistantCitation);
      const followUp = `Explain ${citation}\n\nTerminal context`;
      const providerInput = `${"x".repeat(
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS -
          expandAssistantCitationsForProvider(followUp).length +
          1,
      )}${followUp}`;
      const onSend = vi.fn();
      const preventDefault = vi.fn();

      expect(providerInput.length).toBeLessThan(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
      const result = submitComposerDraft({
        prompt: source === "draft" ? providerInput : "Explain the quote",
        ...(source === "composed provider input" ? { providerInput } : {}),
        submissionTarget: "provider-turn",
        event: { preventDefault },
        onSend,
      });

      expect(result).toEqual({
        validationMessage:
          "Prompt is 1 character over the 120,000-character limit. Shorten or split it before sending.",
        didDispatch: false,
      });
      expect(onSend).not.toHaveBeenCalled();
      expect(preventDefault).toHaveBeenCalledOnce();
    },
  );

  it("keeps the encoded-message limit when citation expansion is shorter", () => {
    const citation = serializeAssistantCitation({
      ...assistantCitation,
      text: "é".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH),
      end: ASSISTANT_CITATION_MAX_TEXT_LENGTH,
    });
    const draft = `${"x".repeat(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS - citation.length + 1,
    )}${citation}`;
    const onSend = vi.fn();

    expect(expandAssistantCitationsForProvider(draft).length).toBeLessThan(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    );
    const result = submitComposerDraft({
      prompt: draft,
      submissionTarget: "provider-turn",
      event: undefined,
      onSend,
    });

    expect(result).toEqual({
      validationMessage:
        "Prompt is 1 character over the 120,000-character limit. Shorten or split it before sending.",
      didDispatch: false,
    });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends canonical citations when expanded input fits exactly after trimming", () => {
    const citation = serializeAssistantCitation(assistantCitation);
    const draft = ` ${"x".repeat(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS - expandAssistantCitationsForProvider(citation).length,
    )}${citation} \n`;
    const dispatchedDrafts: string[] = [];

    const result = submitComposerDraft({
      prompt: draft,
      submissionTarget: "provider-turn",
      event: undefined,
      onSend: () => {
        dispatchedDrafts.push(draft);
      },
    });

    expect(result).toEqual({ validationMessage: null, didDispatch: true });
    expect(dispatchedDrafts).toEqual([draft]);
    expect(dispatchedDrafts[0]).toContain(citation);
    expect(dispatchedDrafts[0]).not.toContain("<assistant_citations>");
  });

  it("does not apply citation-expanded prompt limits to pending user input answers", () => {
    const citation = serializeAssistantCitation(assistantCitation);
    const answer = `${"x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - citation.length)}${citation}`;
    const onSend = vi.fn();

    expect(expandAssistantCitationsForProvider(answer).length).toBeGreaterThan(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
    );
    const result = submitComposerDraft({
      prompt: answer,
      submissionTarget: "pending-user-input",
      event: undefined,
      onSend,
    });

    expect(result).toEqual({ validationMessage: null, didDispatch: true });
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("retains a rejected draft and dispatches its corrected text once", () => {
    let draft = "[fixture-block] Keep the attached file.";
    const sent: string[] = [];
    const preventDefault = vi.fn();
    const extension = {
      snapshot: extensionSnapshot,
      registry: {
        validate: (intent: ComposerIntent) =>
          intent.snapshot.text.includes("[fixture-block]")
            ? ({ decision: "reject", message: "Remove the test marker." } as const)
            : ({ decision: "allow" } as const),
      },
    };
    const submit = () =>
      submitComposerDraft({
        prompt: draft,
        submissionTarget: "provider-turn",
        event: { preventDefault },
        extension,
        onSend: () => {
          sent.push(draft);
          draft = "";
        },
      });

    expect(submit()).toEqual({
      validationMessage: "Remove the test marker.",
      didDispatch: false,
    });
    expect(draft).toBe("[fixture-block] Keep the attached file.");
    expect(sent).toEqual([]);
    expect(preventDefault).toHaveBeenCalledOnce();

    draft = "Keep the attached file.";
    expect(submit()).toEqual({ validationMessage: null, didDispatch: true });
    expect(sent).toEqual(["Keep the attached file."]);
  });

  it.each(["unavailable", "throws"])(
    "blocks a provider turn when the required extension %s, while permitting question answers",
    (failure) => {
      const onSend = vi.fn();
      const validate = vi.fn(() => {
        if (failure === "throws") throw new Error("The selected policy failed.");
        return { decision: "reject", message: "The selected policy is unavailable." } as const;
      });
      const extension = { snapshot: extensionSnapshot, registry: { validate } };
      const result = submitComposerDraft({
        prompt: "Send this draft",
        submissionTarget: "provider-turn",
        event: undefined,
        extension,
        onSend,
      });
      expect(result.didDispatch).toBe(false);
      if (failure === "throws") {
        expect(result.validationMessage).toBeTruthy();
      } else {
        expect(result.validationMessage).toBe("The selected policy is unavailable.");
      }
      expect(onSend).not.toHaveBeenCalled();

      expect(
        submitComposerDraft({
          prompt: "An answer to an existing request",
          submissionTarget: "pending-user-input",
          event: undefined,
          extension,
          onSend,
        }),
      ).toEqual({ validationMessage: null, didDispatch: true });
      expect(onSend).toHaveBeenCalledOnce();
      expect(validate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ submissionTarget: "provider-turn" }),
      );
    },
  );

  it("validates detached text with its captured origin and an immutable current snapshot", () => {
    const validated: ComposerIntent[] = [];
    const onSend = vi.fn();
    const extension = {
      snapshot: extensionSnapshot,
      dispatchMode: "queue" as const,
      registry: {
        validate: (intent: ComposerIntent) => {
          validated.push(intent);
          return { decision: "allow" } as const;
        },
      },
    };
    const transcript = "A transcript completed after navigating away.";
    const result = submitComposerDraft({
      prompt: transcript,
      submissionTarget: "provider-turn",
      event: undefined,
      extension,
      onSend,
    });
    expect(result).toEqual({ validationMessage: null, didDispatch: true });
    expect(validated).toEqual([
      {
        snapshot: {
          environmentId: "origin-environment",
          projectId: "project-a",
          threadId: "origin-thread",
          draftKey: "origin-draft",
          revision: 4,
          text: "A transcript completed after navigating away.",
          attachmentCount: 1,
          canEdit: true,
          canSubmit: true,
          disabledReason: null,
          isRunning: false,
        },
        dispatchMode: "queue",
        submissionTarget: "provider-turn",
      },
    ]);
    expect(Object.isFrozen(validated[0]?.snapshot)).toBe(true);
    expect(onSend).toHaveBeenCalledOnce();
  });

  it("validates the attachments the send dispatches with, not only those present at validation", () => {
    // An image finished compressing after the render the validator saw; the draft store, which
    // the host dispatches from, already holds it.
    const attachmentsInDraft = 1;
    const validatedCounts: number[] = [];
    const onSend = vi.fn();
    const extension = {
      snapshot: { ...extensionSnapshot, attachmentCount: 0 },
      registry: {
        validate: (intent: ComposerIntent) => {
          validatedCounts.push(intent.snapshot.attachmentCount);
          return intent.snapshot.attachmentCount > 0
            ? ({ decision: "reject", message: "Attachments need review." } as const)
            : ({ decision: "allow" } as const);
        },
      },
    };
    const result = submitComposerDraft({
      prompt: "Send this draft",
      submissionTarget: "provider-turn",
      event: undefined,
      extension,
      // The host reads the draft's attachments when it dispatches.
      readAttachmentCount: () => attachmentsInDraft,
      onSend,
    });
    expect(result.didDispatch).toBe(false);
    expect(result.validationMessage).toBe("Attachments need review.");
    expect(onSend).not.toHaveBeenCalled();
    // Validated once, against the attachments the host would actually dispatch.
    expect(validatedCounts).toEqual([1]);
  });

  it("keeps the host input limit authoritative before extension validation", () => {
    const validate = vi.fn(() => ({ decision: "allow" }) as const);
    const onSend = vi.fn();
    const result = submitComposerDraft({
      prompt: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1),
      submissionTarget: "provider-turn",
      event: undefined,
      extension: { snapshot: extensionSnapshot, registry: { validate } },
      onSend,
    });
    expect(result.didDispatch).toBe(false);
    expect(result.validationMessage).toBeTruthy();
    expect(validate).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("isComposerSubmissionBlocked", () => {
  const sendBlocked = {
    noProviderAvailable: true,
    sendDisabledReason: "Messages loading",
    attachmentBlockReason: null,
    environmentUnavailable: false,
  };

  // regression: #9318
  it("lets a pending answer through while provider-turn sends are blocked", () => {
    expect(
      isComposerSubmissionBlocked({ ...sendBlocked, submissionTarget: "pending-user-input" }),
    ).toBe(false);
    expect(isComposerSubmissionBlocked({ ...sendBlocked, submissionTarget: "provider-turn" })).toBe(
      true,
    );
  });

  it("still blocks a pending answer on its attachments or a lost connection", () => {
    const answer = { ...sendBlocked, submissionTarget: "pending-user-input" as const };
    expect(
      isComposerSubmissionBlocked({ ...answer, attachmentBlockReason: "Attach the file again" }),
    ).toBe(true);
    expect(isComposerSubmissionBlocked({ ...answer, environmentUnavailable: true })).toBe(true);
  });
});
