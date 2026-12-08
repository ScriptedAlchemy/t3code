import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ExtensionContextRecord,
} from "@t3tools/contracts";
import type { ComposerIntent, ComposerSnapshot } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { msg, plural, part } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";
import { composerContextFailureMessage } from "../../federation/composerContext";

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
    Partial<Pick<ComposerUiRegistry, "inspectContext">>;
  readonly dispatchMode?: ComposerIntent["dispatchMode"];
};

function getComposerExtensionValidationMessage(
  input: ComposerSubmissionInput,
  extension: ComposerExtensionValidation | undefined,
): string | null {
  if (!extension) return null;
  const contexts = extension.snapshot.extensionContexts ?? [];
  const missing = collectComposerContextReferences(input.prompt).find(
    (reference) =>
      reference.kind === "plugin" &&
      !contexts.some((record) => record.contextId === reference.contextId),
  );
  if (missing)
    return composerContextFailureMessage({
      ok: false,
      contextId: missing.contextId,
      reason: "unavailable",
    });
  if (
    !extension.registry.inspectContext &&
    contexts.some((record) => record.kind === "plugin" && "required" in record && record.required)
  )
    return composerContextFailureMessage({ ok: false, contextId: "", reason: "unavailable" });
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
  if (contextFailure) return composerContextFailureMessage(contextFailure);
  if (input.submissionTarget === "pending-user-input") {
    return contexts.length > 0
      ? m(msg("Remove extension context before answering this question."))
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
    return m(msg("A composer extension could not validate this message."));
  }
}

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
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
  resolve: MessageResolver = m,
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
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent) => boolean | void;
    extension?: ComposerExtensionValidation;
    /**
     * How many attachments the host will dispatch. An image can finish compressing after the
     * render the validator saw, so the final attachments are validated again before dispatch.
     */
    readAttachmentCount?: () => number;
    readExtensionContexts?: () => ReadonlyArray<ExtensionContextRecord>;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  let extension =
    options.extension && options.readAttachmentCount
      ? withFinalAttachmentCount(options.extension, options.readAttachmentCount())
      : options.extension;
  if (extension && options.readExtensionContexts)
    extension = {
      ...extension,
      snapshot: { ...extension.snapshot, extensionContexts: options.readExtensionContexts() },
    };
  const validationMessage =
    getComposerSubmissionValidationMessage(options) ??
    getComposerExtensionValidationMessage(options, extension);
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  if (options.onSend(options.event) === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}
