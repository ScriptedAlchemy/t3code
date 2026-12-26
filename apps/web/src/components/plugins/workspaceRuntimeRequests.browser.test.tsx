import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, NodeId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { WorkspaceActionResult } from "@t3tools/plugin-api/ui";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, rs } from "@rstest/core";

import { createWorkspaceFocusController, workspaceAreaProps } from "~/lib/workspaceFocus";
import { act, render } from "../../../test/render";
import { focusRuntimeRequest, requestDestination } from "./workspaceRuntimeRequests";
import { within } from "@testing-library/dom";
import { pressKeys } from "../../../test/browserActions";

type FocusPort = Parameters<typeof focusRuntimeRequest>[0]["focus"];

const environmentId = EnvironmentId.make("local");
const origin = scopeThreadRef(environmentId, ThreadId.make("request-origin"));
const owner = scopeThreadRef(environmentId, ThreadId.make("request-owner"));
const request: OrchestrationV2RuntimeRequest = {
  id: RuntimeRequestId.make("approval"),
  nodeId: NodeId.make("command"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status: "pending",
  responseCapability: { type: "not_resumable", reason: "Provider session ended" },
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
  resolvedAt: null,
};

/**
 * Focuses through the real workspace controller once the destination commits. It checks the
 * request is still live before each attempt and settles only on the document's actual focus.
 */
function workspaceFocusPort(cleanup: DisposableStack): FocusPort {
  return (target, doc, { isAvailable, onSettled, signal }) => {
    const controller = createWorkspaceFocusController(doc);
    const observer = new MutationObserver(() => attempt());
    let settled = false;
    const stop = () => {
      observer.disconnect();
      signal?.removeEventListener("abort", cancel);
      controller.dispose();
    };
    const settle = (result: "focused" | "unavailable" | "cancelled") => {
      if (settled) return;
      settled = true;
      stop();
      onSettled(result);
    };
    const cancel = () => settle("cancelled");
    const attempt = () => {
      if (settled) return;
      if (!isAvailable()) {
        settle("unavailable");
        return;
      }
      if (!controller.focus(target.area, target.restore ?? true, target.selector)) return;
      const element = target.selector ? doc.querySelector(target.selector) : null;
      if (element && doc.activeElement === element) settle("focused");
    };
    cleanup.defer(stop);
    if (signal?.aborted) {
      cancel();
      return;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true });
    attempt();
  };
}

function OriginThread({ onOpen }: { onOpen: () => void }) {
  return (
    <section
      {...workspaceAreaProps("conversation", 1, "Origin conversation")}
      data-chat-thread-key={scopedThreadKey(origin)}
    >
      <button type="button" onClick={onOpen}>
        Open request
      </button>
    </section>
  );
}

function OwnerThread() {
  return (
    <section
      {...workspaceAreaProps("conversation", 1, "Owner conversation")}
      data-chat-thread-key={scopedThreadKey(owner)}
    >
      <button type="button" data-runtime-request-id={request.id}>
        Review command
      </button>
    </section>
  );
}

interface OpenInput {
  readonly view: Window;
  readonly ownerPopout: Window | undefined;
  readonly showOwner: () => void;
}

/**
 * The main window and a same-origin pop-out. The origin thread is in `originIn`; the owner
 * thread already has the pop-out when the origin is the main window, and otherwise mounts in
 * the main window only after the request opens it.
 */
function Workspace({
  originIn,
  onOpen,
}: {
  originIn: "main" | "popout";
  onOpen: (input: OpenInput) => void;
}) {
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [ownerShown, setOwnerShown] = useState(originIn === "main");
  const popout = frame?.contentWindow ?? undefined;
  const originThread = popout && (
    <OriginThread
      onOpen={() =>
        onOpen({
          view: originIn === "main" ? window : popout,
          ownerPopout: originIn === "main" ? popout : undefined,
          showOwner: () => setOwnerShown(true),
        })
      }
    />
  );
  const ownerThread = ownerShown && <OwnerThread />;
  return (
    <>
      {originIn === "main" ? originThread : ownerThread}
      <iframe title="Pop-out" sandbox="allow-same-origin" ref={setFrame} />
      {popout &&
        createPortal(originIn === "main" ? ownerThread : originThread, popout.document.body)}
    </>
  );
}

function buttonNamed(doc: Document, name: string) {
  const button = Array.from(doc.querySelectorAll("button")).find(
    (element) => element.textContent === name,
  );
  expect(button).toBeDefined();
  return button!;
}

it.each([
  { from: "a pop-out", to: "the main window", originIn: "popout" },
  { from: "the main window", to: "its pop-out", originIn: "main" },
] as const)(
  "focuses the request in $to when $from opens it and keeps the origin control",
  async ({ originIn }) => {
    using cleanup = new DisposableStack();
    const focus = rs.fn(workspaceFocusPort(cleanup));
    const onUnavailable = rs.fn();
    const result = rs.fn<(value: WorkspaceActionResult) => void>();
    await using screen = await render(
      <Workspace
        originIn={originIn}
        onOpen={({ view, ownerPopout, showOwner }) => {
          void focusRuntimeRequest({
            target: owner,
            request,
            destination: requestDestination({
              ownThread: false,
              popout: ownerPopout,
              view,
              mainWindow: window,
            }),
            open: showOwner,
            focus,
            isAvailable: () => true,
            onUnavailable,
          }).then(result);
        }}
      />,
    );
    const frame = within(screen.container).getByTitle("Pop-out", {
      exact: false,
    }) as HTMLIFrameElement;
    const popoutDocument = frame.contentDocument!;
    const [originDocument, destinationDocument] =
      originIn === "main" ? [document, popoutDocument] : [popoutDocument, document];
    const openRequest = buttonNamed(originDocument, "Open request");
    const focusedRequests: string[] = [];
    const rememberRequestFocus = (event: FocusEvent) => {
      const id = (event.target as Element).getAttribute("data-runtime-request-id");
      if (id) focusedRequests.push(id);
    };
    destinationDocument.addEventListener("focusin", rememberRequestFocus);
    cleanup.defer(() => destinationDocument.removeEventListener("focusin", rememberRequestFocus));

    await act(() => openRequest.focus());
    await pressKeys("{Enter}");

    await rs.waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({ status: "completed", returnFocus: false }),
    );
    expect(focus.mock.calls.map(([, doc]) => doc)).toEqual([destinationDocument]);
    expect(destinationDocument.activeElement).toBe(
      destinationDocument.querySelector(
        `[data-chat-thread-key="${CSS.escape(scopedThreadKey(owner))}"] [data-runtime-request-id="${CSS.escape(request.id)}"]`,
      ),
    );
    expect(focusedRequests).toEqual([request.id]);
    expect(openRequest.isConnected).toBe(true);
    expect(buttonNamed(originDocument, "Open request")).toBe(openRequest);
    expect(onUnavailable).not.toHaveBeenCalled();
  },
);
