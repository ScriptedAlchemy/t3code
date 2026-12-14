import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import type { WorkspacePanelProps } from "@t3tools/plugin-api/ui";
import { use, useLayoutEffect, useState } from "react";

import { getDocumentActivity, subscribeDocumentActivity } from "~/lib/documentActivity";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { COMPOSER_TYPING_IDLE_MS } from "../chat/composerTypingGuard";
import {
  OPERATOR_ACTIVITY_IDLE_MS,
  operatorActionKind,
  operatorActivityScope,
  type OperatorActivity,
} from "./operatorActivity";

type Signals = Pick<WorkspacePanelProps, "operatorPresence" | "operatorActivity">;
type Interaction =
  | { readonly kind: "pointer"; readonly target: Element }
  | { readonly kind: "sent" | "approved"; readonly column: Element };

const empty: Signals = {};

export function useOperatorPresence(
  view: Window,
  threadRef: ScopedThreadRef,
  projectId: ProjectId,
  generation: string | null,
): Signals {
  const activeGeneration = use(HiddenThreadContext) ? null : generation;
  const { environmentId, threadId } = threadRef;
  const [snapshot, setSnapshot] = useState<{ generation: string; signals: Signals }>();
  if (snapshot && snapshot.generation !== activeGeneration) setSnapshot(undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks external focus, input and actions in the panel's own window
  useLayoutEffect(() => {
    if (activeGeneration === null) return;
    const doc = view.document;
    const scope = operatorActivityScope({ environmentId, threadId }, projectId);
    let editor: Element | null = null;
    let typingIdle: number | undefined;
    let interaction: Interaction | undefined;
    let interactionIdle: number | undefined;
    let previous: Signals | undefined;
    const clearTyping = () => {
      view.clearTimeout(typingIdle);
      typingIdle = undefined;
    };
    const clearInteraction = () => {
      interaction = undefined;
      view.clearTimeout(interactionIdle);
    };
    const windowActive = () => {
      const { visible, focused } = getDocumentActivity(view);
      return visible && focused;
    };
    const ownsAction = (column: Element, active: Element | null) =>
      column.ownerDocument === doc &&
      scope.chatColumn(column) === column &&
      column.checkVisibility({ visibilityProperty: true }) &&
      (active === doc.body || scope.chatColumn(active) === column);
    const publish = (focusedElement?: Element | null) => {
      const available = windowActive();
      const element = focusedElement === undefined ? doc.activeElement : focusedElement;
      const active = available && element?.ownerDocument === doc ? element : null;
      const column = scope.chatColumn(active);
      const nextEditor =
        column && active?.matches('[data-chat-composer-form] [data-testid="composer-editor"]')
          ? active
          : null;
      if (editor !== nextEditor) {
        clearTyping();
        editor = nextEditor;
      }
      const operatorPresence = column
        ? typingIdle === undefined
          ? "focused"
          : "composing"
        : undefined;
      if (
        interaction &&
        (!available || (interaction.kind !== "pointer" && !ownsAction(interaction.column, active)))
      ) {
        clearInteraction();
      }
      const pointerActivity =
        interaction?.kind === "pointer" && interaction.target.ownerDocument === doc
          ? scope.viewActivity(interaction.target)
          : undefined;
      if (interaction?.kind === "pointer" && !pointerActivity) clearInteraction();
      const operatorActivity: OperatorActivity | undefined =
        interaction && interaction.kind !== "pointer"
          ? { kind: interaction.kind }
          : (pointerActivity ??
            (operatorPresence === "composing"
              ? { kind: operatorPresence }
              : (scope.viewActivity(active) ?? (operatorPresence && { kind: operatorPresence }))));
      const old = previous?.operatorActivity;
      if (
        previous &&
        previous.operatorPresence === operatorPresence &&
        old?.kind === operatorActivity?.kind &&
        old?.targetThreadId === operatorActivity?.targetThreadId &&
        old?.number === operatorActivity?.number &&
        old?.path === operatorActivity?.path
      )
        return;
      previous = {
        ...(operatorPresence && { operatorPresence }),
        ...(operatorActivity && { operatorActivity }),
      };
      setSnapshot({ generation: activeGeneration, signals: previous });
    };
    const remember = (next: Interaction) => {
      clearInteraction();
      interaction = next;
      interactionIdle = view.setTimeout(() => {
        interaction = undefined;
        publish();
      }, OPERATOR_ACTIVITY_IDLE_MS);
      publish();
    };
    const onInput = (event: Event) => {
      if (
        !event.isTrusted ||
        event.target !== editor ||
        doc.activeElement !== editor ||
        !windowActive()
      )
        return;
      clearInteraction();
      clearTyping();
      typingIdle = view.setTimeout(() => {
        typingIdle = undefined;
        publish();
      }, COMPOSER_TYPING_IDLE_MS);
      publish();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!event.isTrusted) return;
      const target = isElementOfAnyWindow(event.target) ? event.target : null;
      if (windowActive() && target && scope.viewActivity(target)) {
        remember({ kind: "pointer", target });
      } else {
        clearInteraction();
        publish();
      }
    };
    const onFocusIn = () => {
      if (interaction?.kind === "pointer") clearInteraction();
      publish();
    };
    const onFocusOut = (event: FocusEvent) => {
      publish(isElementOfAnyWindow(event.relatedTarget) ? event.relatedTarget : doc.body);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isTrusted && interaction?.kind === "pointer") {
        clearInteraction();
        publish();
      }
    };
    const onAction = (event: Event) => {
      const target = event.target;
      const kind = operatorActionKind(event);
      if (
        kind &&
        windowActive() &&
        isElementOfAnyWindow(target) &&
        target.ownerDocument === doc &&
        target.matches("[data-chat-column]") &&
        ownsAction(target, doc.activeElement)
      ) {
        remember({ kind, column: target });
      }
    };
    const stop = subscribeDocumentActivity(publish, view);
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("focusout", onFocusOut, true);
    doc.addEventListener("input", onInput, true);
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("keydown", onKeyDown, true);
    doc.addEventListener("t3:operator-action", onAction, true);
    const observer = new MutationObserver(() => publish());
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "hidden",
        "inert",
        "aria-hidden",
        "data-closed",
        "data-workspace-unavailable",
        "data-chat-thread-key",
        "data-chat-project-id",
        "data-side-chat-pane",
        "data-operator-owner-thread-key",
        "data-operator-owner-project-id",
        "data-operator-activity",
        "data-operator-thread-id",
        "data-operator-number",
        "data-operator-path",
      ],
    });
    publish();
    return () => {
      stop();
      observer.disconnect();
      doc.removeEventListener("focusin", onFocusIn, true);
      doc.removeEventListener("focusout", onFocusOut, true);
      doc.removeEventListener("input", onInput, true);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("t3:operator-action", onAction, true);
      clearTyping();
      clearInteraction();
    };
  }, [view, environmentId, threadId, projectId, activeGeneration]);

  return snapshot?.generation === activeGeneration ? snapshot.signals : empty;
}
