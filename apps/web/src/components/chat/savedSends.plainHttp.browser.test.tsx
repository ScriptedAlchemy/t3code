import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { selectSavedSends, useComposerDraftStore } from "../../composerDraftStore";
import { useSavedSends } from "./savedSends";

// Browsers offer locks on secure origins only, and the module looks for them once.
vi.hoisted(() => {
  Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
});
const threadRef = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("thread"));
const id = MessageId.make("message");

function Page() {
  useSavedSends(threadRef, threadRef.environmentId);
  return null;
}

it("over plain HTTP, a window waits while another says that it is sending the message", async () => {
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
  const store = useComposerDraftStore.getState();
  store.setPrompt(threadRef, "Sent there");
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
  // This page finds it in storage.
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const saved = () => selectSavedSends(threadRef)(useComposerDraftStore.getState());
  await using _page = await render(
    <AppAtomRegistryProvider>
      <Page />
    </AppAtomRegistryProvider>,
  );
  await vi.waitFor(() => expect(asked).toEqual([true, true]), 4_000);
  expect(saved()).toMatchObject([{ status: "unconfirmed" }]);
  expect(saved()[0]!.shown).toBeUndefined();
  sending = false;
  // This page has no connection to ask over, so it also waits for that in vain.
  await vi.waitFor(() => expect(saved()).toMatchObject([{ shown: {} }]), 9_000);
  expect(store.getComposerDraft(threadRef)?.prompt).toBe("Sent there");
});
