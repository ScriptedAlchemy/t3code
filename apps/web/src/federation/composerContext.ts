import { type ExtensionContextRecord, type PluginContextScope } from "@t3tools/contracts";
import type { ComposerContextFailure } from "@t3tools/plugin-api/ui";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg, mSource } from "gt-react";

import { useComposerDraftStore, type ComposerThreadTarget } from "~/composerDraftStore";
import type { MessageResolver } from "~/i18n/messages";
import { getUiComposition } from "./uiComposition";

export function composerContextFailureMessage(
  failure: ComposerContextFailure,
  resolve: MessageResolver = mSource,
): string {
  switch (failure.reason) {
    case "unavailable":
      return resolve(
        msg(
          "A required context extension is unavailable. Restore the extension or remove its context item before sending.",
        ),
      );
    case "invalid":
      return resolve(
        msg(
          "A context extension could not read this item. Restore a compatible extension or remove the item before sending.",
        ),
      );
    case "scope":
      return resolve(
        msg(
          "A context item belongs to another project or thread. Return to its scope or remove it before sending.",
        ),
      );
    case "changed":
      return resolve(
        msg(
          "The draft or its context extension changed while preparing this message. Review it and send again.",
        ),
      );
  }
}

export function inspectComposerExtensionContext(input: {
  readonly prompt: string;
  readonly records: ReadonlyArray<ExtensionContextRecord>;
  readonly scope: PluginContextScope;
}): ComposerContextFailure | null {
  const ids = new Set(input.records.map((record) => record.contextId));
  const missing = collectComposerContextReferences(input.prompt).find(
    (reference) => reference.kind === "plugin" && !ids.has(reference.contextId),
  );
  return missing
    ? { ok: false, contextId: missing.contextId, reason: "unavailable" }
    : getUiComposition().inspectContext(input.records, input.scope);
}

export async function prepareComposerExtensionContext(input: {
  readonly resolve?: MessageResolver;
  readonly target: ComposerThreadTarget;
  readonly prompt: string;
  readonly records: ReadonlyArray<ExtensionContextRecord>;
  readonly scope: PluginContextScope;
}) {
  const failure = inspectComposerExtensionContext(input);
  if (failure)
    return { ok: false as const, message: composerContextFailureMessage(failure, input.resolve) };
  if (input.records.length === 0)
    return { ok: true as const, records: input.records, isCodeCurrent: () => true };
  const registry = getUiComposition();
  const captured = useComposerDraftStore.getState().getComposerDraft(input.target);
  const session =
    typeof input.target === "string"
      ? useComposerDraftStore.getState().getDraftSession(input.target)
      : null;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
  const isCurrent = () =>
    getUiComposition() === registry &&
    useComposerDraftStore.getState().getComposerDraft(input.target) === captured &&
    (typeof input.target !== "string" ||
      useComposerDraftStore.getState().getDraftSession(input.target) === session);
  const unsubscribeDraft = useComposerDraftStore.subscribe(() => {
    if (!isCurrent()) controller.abort();
  });
  const capturedRegistry = registry.getSnapshot();
  const unsubscribeRegistry = registry.subscribe(() => {
    if (registry.getSnapshot() !== capturedRegistry) controller.abort();
  });
  let abortListener: (() => void) | undefined;
  try {
    const interrupted = new Promise<ComposerContextFailure>((resolve) => {
      abortListener = () => resolve({ ok: false, contextId: "", reason: "changed" });
      signal.addEventListener("abort", abortListener, { once: true });
      if (signal.aborted) abortListener();
    });
    const result = await Promise.race([
      registry.prepareContext(input.records, input.scope, signal, isCurrent),
      interrupted,
    ]);
    const preparedRegistry = registry.getSnapshot();
    return result.ok
      ? {
          ...result,
          isCodeCurrent: () => {
            const currentSession =
              typeof input.target === "string"
                ? useComposerDraftStore.getState().getDraftSession(input.target)
                : null;
            return (
              getUiComposition() === registry &&
              registry.getSnapshot() === preparedRegistry &&
              currentSession?.environmentId === session?.environmentId &&
              currentSession?.projectId === session?.projectId &&
              currentSession?.threadId === session?.threadId
            );
          },
        }
      : { ok: false as const, message: composerContextFailureMessage(result, input.resolve) };
  } finally {
    unsubscribeDraft();
    unsubscribeRegistry();
    if (abortListener) signal.removeEventListener("abort", abortListener);
    controller.abort();
  }
}
