import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import type { WorkspacePanelProps } from "@t3tools/plugin-api/ui";
import { use, useLayoutEffect, useState } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { COMPOSER_TYPING_IDLE_MS } from "../chat/composerTypingGuard";

export function useOperatorPresence(
  view: Window,
  threadRef: ScopedThreadRef,
  projectId: ProjectId,
  generation: string | null,
) {
  const activeGeneration = use(HiddenThreadContext) ? null : generation;
  const threadKey = scopedThreadKey(threadRef);
  const [presence, setPresence] = useState<WorkspacePanelProps["operatorPresence"]>();

  if (activeGeneration === null && presence !== undefined) setPresence(undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks focus and input in the panel's own window
  useLayoutEffect(() => {
    if (activeGeneration === null) return;
    const doc = view.document;
    let editor: Element | null = null;
    let idle: number | undefined;
    const focusedElement = () => {
      const { visible, focused } = getDocumentActivity(view);
      const active = doc.activeElement;
      const column = active?.closest<HTMLElement>("[data-chat-thread-key]");
      return visible &&
        focused &&
        column?.dataset.chatThreadKey === threadKey &&
        column.dataset.chatProjectId === projectId &&
        !column.closest("[data-side-chat-pane], [inert]")
        ? active
        : null;
    };
    const onInput = (event: Event) => {
      if (!event.isTrusted || event.target !== editor) return;
      if (idle === undefined) {
        if (focusedElement() !== editor) return;
        setPresence("composing");
      } else view.clearTimeout(idle);
      idle = view.setTimeout(() => {
        idle = undefined;
        setPresence(focusedElement() ? "focused" : undefined);
      }, COMPOSER_TYPING_IDLE_MS);
    };
    const clear = () => {
      editor?.removeEventListener("input", onInput);
      editor = null;
      view.clearTimeout(idle);
      idle = undefined;
    };
    const sync = () => {
      clear();
      const active = focusedElement();
      setPresence(active ? "focused" : undefined);
      if (active?.matches('[data-chat-composer-form] [data-testid="composer-editor"]')) {
        editor = active;
        editor.addEventListener("input", onInput);
      }
    };
    const stop = subscribeDocumentActivity(sync, view);
    doc.addEventListener("focusin", sync, true);
    doc.addEventListener("focusout", sync, true);
    sync();
    return () => {
      stop();
      doc.removeEventListener("focusin", sync, true);
      doc.removeEventListener("focusout", sync, true);
      clear();
    };
  }, [view, threadKey, projectId, activeGeneration]);

  return presence;
}
