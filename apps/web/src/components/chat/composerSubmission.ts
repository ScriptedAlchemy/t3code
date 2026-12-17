import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ExtensionContextRecord,
  type PreviewAnnotationPayload,
} from "@t3tools/contracts";
import type { ComposerIntent, ComposerSnapshot } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { mSource, getLocale, msg, plural, part } from "gt-react";

import { composerContextFailureMessage } from "../../federation/composerContext";
import { ensureInlineContextReferences } from "../../lib/composerContextReferences";
import { previewAnnotationContextReference } from "../../lib/composerContextRecords";
import type { MessageResolver } from "../../i18n/messages";

type ComposerSubmitEvent = { preventDefault: () => void };

type ComposerSubmissionInput = {
  prompt: string;
  providerInput?: string;
  submissionTarget: "provider-turn" | "pending-user-input";
};

// These validators admit new composer drafts. Resume and queued-message dispatch remain
// separate host actions, and server authorization still applies at dispatch.
export type ComposerExtensionValidation = {
  readonly snapshot: ComposerSnapshot;
  readonly registry: Pick<ComposerUiRegistry, "validate"> &
    Partial<Pick<ComposerUiRegistry, "inspectContext" | "prepare" | "getSnapshot">>;
  readonly dispatchMode?: ComposerIntent["dispatchMode"];
};

/** Carries the outgoing intent separately from the user's retained draft. */
export interface PreparedComposerSubmission {
  readonly source: ComposerSnapshot;
  readonly intent: ComposerIntent;
  readonly isCurrent: () => boolean;
  /** Finishes the pipeline once the host's existing image hold has resolved. */
  readonly afterAttachments?: (input: {
    readonly prompt: string;
    readonly attachmentCount: number;
    readonly extensionContexts: ReadonlyArray<ExtensionContextRecord>;
  }) => {
    readonly validationMessage: string | null;
    readonly prepared: PreparedComposerSubmission | undefined;
  };
}

/** Admits an annotation written to the draft in the same tick as its explicit Send action. */
export function prepareComposerAnnotationSubmission(input: {
  readonly prompt: string;
  readonly resolve?: MessageResolver;
  readonly annotation: PreviewAnnotationPayload;
  readonly attachmentCount: number;
  readonly extensionContexts: ReadonlyArray<ExtensionContextRecord>;
  readonly extension: ComposerExtensionValidation;
}) {
  const sourcePrompt = ensureInlineContextReferences(input.prompt, [
    previewAnnotationContextReference(input.annotation),
  ]);
  let prepared: PreparedComposerSubmission | undefined;
  const result = submitComposerDraft({
    prompt: sourcePrompt,
    resolve: input.resolve ?? mSource,
    submissionTarget: "provider-turn",
    event: undefined,
    extension: input.extension,
    readAttachmentCount: () => input.attachmentCount,
    readExtensionContexts: () => input.extensionContexts,
    retainPreparation: true,
    onSend: (_event, next) => {
      prepared = next;
    },
  });
  return { sourcePrompt, validationMessage: result.validationMessage, prepared };
}

function getComposerExtensionValidationMessage(
  input: ComposerSubmissionInput,
  extension: ComposerExtensionValidation | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  if (!extension) return null;
  const contexts = extension.snapshot.extensionContexts ?? [];
  const missing = collectComposerContextReferences(input.prompt).find(
    (reference) =>
      reference.kind === "plugin" &&
      !contexts.some((record) => record.contextId === reference.contextId),
  );
  if (missing)
    return composerContextFailureMessage(
      {
        ok: false,
        contextId: missing.contextId,
        reason: "unavailable",
      },
      resolve,
    );
  if (
    !extension.registry.inspectContext &&
    contexts.some((record) => record.kind === "plugin" && "required" in record && record.required)
  )
    return composerContextFailureMessage(
      { ok: false, contextId: "", reason: "unavailable" },
      resolve,
    );
  const contextFailure = extension.registry.inspectContext?.(
    extension.snapshot.extensionContexts ?? [],
    {
      environmentId: EnvironmentId.make(extension.snapshot.environmentId),
      projectId:
        extension.snapshot.projectId === null ? null : ProjectId.make(extension.snapshot.projectId),
      threadId:
        extension.snapshot.threadId === null ? null : ThreadId.make(extension.snapshot.threadId),
    },
  );
  if (contextFailure) return composerContextFailureMessage(contextFailure, resolve);
  if (input.submissionTarget === "pending-user-input") {
    return contexts.length > 0
      ? resolve(msg("Remove extension context before answering this question."))
      : null;
  }
  try {
    const result = extension.registry.validate({
      snapshot: Object.freeze({
        ...extension.snapshot,
        text: input.prompt,
        revision: extension.snapshot.revision + (extension.snapshot.text === input.prompt ? 0 : 1),
      }),
      submissionTarget: input.submissionTarget,
      ...(extension.dispatchMode !== undefined ? { dispatchMode: extension.dispatchMode } : {}),
    });
    return result.decision === "allow" ? null : result.message;
  } catch {
    return resolve(msg("A composer extension could not validate this message."));
  }
}

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = mSource,
  locale: string = getLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

export function getComposerSubmissionValidationMessage(
  options: ComposerSubmissionInput,
  resolve: MessageResolver = mSource,
): string | null {
  return options.submissionTarget === "provider-turn"
    ? getComposerPromptLengthValidationMessage(options.providerInput ?? options.prompt, resolve)
    : null;
}

// Answering a question responds to the open request instead of starting a provider turn, so
// provider and turn-send state must not block it. Its own attachments and connection still do.
export function isComposerSubmissionBlocked(input: {
  submissionTarget: ComposerSubmissionInput["submissionTarget"];
  noProviderAvailable: boolean;
  sendDisabledReason: string | null;
  attachmentBlockReason: string | null;
  environmentUnavailable: boolean;
}): boolean {
  return input.submissionTarget === "pending-user-input"
    ? input.attachmentBlockReason !== null || input.environmentUnavailable
    : input.noProviderAvailable || input.sendDisabledReason !== null;
}

function withFinalAttachmentCount(
  extension: ComposerExtensionValidation,
  attachmentCount: number,
): ComposerExtensionValidation {
  return extension.snapshot.attachmentCount === attachmentCount
    ? extension
    : Object.freeze({
        ...extension,
        snapshot: Object.freeze({ ...extension.snapshot, attachmentCount }),
      });
}

export function submitComposerDraft(
  options: ComposerSubmissionInput & {
    resolve?: MessageResolver;
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent, prepared?: PreparedComposerSubmission) => boolean | void;
    extension?: ComposerExtensionValidation;
    /**
     * How many attachments the host will dispatch. An image can finish compressing after the
     * render the validator saw, so the final attachments are validated again before dispatch.
     */
    readAttachmentCount?: () => number;
    readExtensionContexts?: () => ReadonlyArray<ExtensionContextRecord>;
    /** The host retains this send while accepted images are still compressing. */
    deferUntilAttachmentsReady?: boolean;
    /** Keeps the completed validation token for a send that was previously deferred. */
    retainPreparation?: boolean;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  const m = options.resolve ?? mSource;
  let extension =
    options.extension && options.readAttachmentCount
      ? withFinalAttachmentCount(options.extension, options.readAttachmentCount())
      : options.extension;
  if (extension && options.readExtensionContexts)
    extension = {
      ...extension,
      snapshot: { ...extension.snapshot, extensionContexts: options.readExtensionContexts() },
    };
  let prepared: PreparedComposerSubmission | undefined;
  let input: ComposerSubmissionInput = options;
  if (extension && options.submissionTarget === "provider-turn") {
    const source: ComposerSnapshot = Object.freeze({
      ...extension.snapshot,
      text: options.prompt,
      revision: extension.snapshot.revision + (extension.snapshot.text === options.prompt ? 0 : 1),
    });
    const registry = extension.registry;
    const capturedRegistry = registry.getSnapshot?.();
    const isCurrent = () => registry.getSnapshot?.() === capturedRegistry;
    const identity: PreparedComposerSubmission = {
      source,
      intent: {
        snapshot: source,
        submissionTarget: options.submissionTarget,
        ...(extension.dispatchMode !== undefined && { dispatchMode: extension.dispatchMode }),
      },
      isCurrent,
    };
    if (options.deferUntilAttachmentsReady) {
      const deferred = Object.freeze<PreparedComposerSubmission>({
        ...identity,
        afterAttachments: (final) => {
          let completed: PreparedComposerSubmission | undefined;
          if (!isCurrent())
            return {
              validationMessage: m(
                msg(
                  "Composer preparation changed before dispatch. Review the draft and send again.",
                ),
              ),
              prepared: undefined,
            };
          const result = submitComposerDraft({
            ...options,
            event: undefined,
            prompt: final.prompt,
            deferUntilAttachmentsReady: false,
            retainPreparation: true,
            readAttachmentCount: () => final.attachmentCount,
            readExtensionContexts: () => final.extensionContexts,
            onSend: (_event, next) => {
              completed = next;
            },
          });
          return { validationMessage: result.validationMessage, prepared: completed };
        },
      });
      const sent = options.onSend(options.event, deferred);
      if (sent === false) options.event?.preventDefault();
      return { validationMessage: null, didDispatch: sent !== false };
    }
    if (options.retainPreparation) prepared = Object.freeze(identity);
  }
  if (extension?.registry.prepare && options.submissionTarget === "provider-turn") {
    const source: ComposerSnapshot = Object.freeze({
      ...extension.snapshot,
      text: options.prompt,
      revision: extension.snapshot.revision + (extension.snapshot.text === options.prompt ? 0 : 1),
    });
    try {
      const result = extension.registry.prepare({
        snapshot: source,
        submissionTarget: options.submissionTarget,
        ...(extension.dispatchMode !== undefined && { dispatchMode: extension.dispatchMode }),
      });
      if (result.decision === "reject") {
        options.event?.preventDefault();
        return { validationMessage: result.message, didDispatch: false };
      }
      prepared =
        result.hasTransforms || options.retainPreparation
          ? Object.freeze({ source, intent: result.intent, isCurrent: result.isCurrent })
          : undefined;
      input = { ...options, prompt: result.intent.snapshot.text };
      extension = {
        ...extension,
        snapshot: result.intent.snapshot,
        ...(result.intent.dispatchMode !== undefined && {
          dispatchMode: result.intent.dispatchMode,
        }),
      };
    } catch {
      options.event?.preventDefault();
      return {
        validationMessage: m(msg("A composer extension could not prepare this message.")),
        didDispatch: false,
      };
    }
  }
  const validationMessage =
    getComposerSubmissionValidationMessage(input, options.resolve) ??
    getComposerExtensionValidationMessage(input, extension, options.resolve) ??
    (prepared && !prepared.isCurrent()
      ? m(msg("Composer preparation changed before dispatch. Review the draft and send again."))
      : null);
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  const sent = prepared ? options.onSend(options.event, prepared) : options.onSend(options.event);
  if (sent === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}
