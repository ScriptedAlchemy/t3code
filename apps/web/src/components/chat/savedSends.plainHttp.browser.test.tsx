import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, rs } from "@rstest/core";

import { fakeTimers, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { selectSavedSends, settleSavedSend, useComposerDraftStore } from "../../composerDraftStore";
import { endSavedSend, useSavedSends } from "./savedSends";

// Browsers offer locks on secure origins only, and the module looks for them once.
rs.hoisted(() => {
  Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
});
const threadRef = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
const id = MessageId.make("message");

function Page() {
  useSavedSends(threadRef, threadRef.environmentId);
  return null;
}

const store = useComposerDraftStore.getState();
const saved = () => selectSavedSends(threadRef)(useComposerDraftStore.getState());
const send = () =>
  store.clearComposerContent(threadRef, {
    savedSend: {
      kind: "thread",
      deliveries: [
        { threadId: threadRef.threadId, commandId: CommandId.make("command"), messageId: id },
      ],
      settings: {
        runtimeMode: "full-access",
        interactionMode: "default",
        modelSelectionByProvider: {},
        activeProvider: null,
      },
    },
  });
const renderPage = () =>
  render(
    <AppAtomRegistryProvider>
      <Page />
    </AppAtomRegistryProvider>,
  );
const emptiesDraft = (): Disposable => ({
  [Symbol.dispose]: () => {
    settleSavedSend(id);
    store.setPrompt(threadRef, "");
  },
});
/** Longer than a page waits for other windows and then for the server. */
const LONG_MS = 8_000;

it("over plain HTTP, a window waits while another says that it is sending the message", async () => {
  using _draft = emptiesDraft();
  // The other window: it answers while it sends.
  const other = new BroadcastChannel("t3code:saved-sends");
  using _other = { [Symbol.dispose]: () => other.close() };
  let sending = true;
  const asked: boolean[] = [];
  other.addEventListener("message", ({ data }) => {
    if (data.asks !== id) return;
    asked.push(sending);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is scoped to the origin
    if (sending) other.postMessage({ sending: id });
  });
  store.setPrompt(threadRef, "Sent there");
  send();
  // This page finds it in storage.
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  await using _page = await renderPage();
  await rs.waitFor(() => expect(asked).toEqual([true, true]), 4_000);
  expect(saved()).toMatchObject([{ status: "unconfirmed" }]);
  expect(saved()[0]!.shown).toBeUndefined();
  sending = false;
  // This page has no connection to ask over, so it also waits for that in vain.
  await rs.waitFor(() => expect(saved()).toMatchObject([{ shown: {} }]), 9_000);
  expect(store.getComposerDraft(threadRef)?.prompt).toBe("Sent there");
});

it("a message comes back when its send fails long after it began, beside a new draft", async () => {
  using _draft = emptiesDraft();
  using _timers = fakeTimers();
  await using _page = await renderPage();
  store.setPrompt(threadRef, "Sent here");
  send();
  await rs.advanceTimersByTimeAsync(LONG_MS);
  store.setPrompt(threadRef, "Next");
  endSavedSend(id, "failed");
  expect(saved()).toMatchObject([{ status: "unconfirmed" }]);
  await rs.advanceTimersByTimeAsync(LONG_MS);
  expect(saved()).toMatchObject([{ status: "returned" }]);
});
