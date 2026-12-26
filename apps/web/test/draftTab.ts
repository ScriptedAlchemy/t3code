import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { commands } from "@rstest/browser";

import { randomUUID } from "../src/lib/utils";

// The first request builds the bundle of `realTabFixture`, which takes seconds on a busy machine.
// Waiting for it while the file loads keeps that out of the first test's time limit.
await fetch("/test/real-tab/draft.js");

// Test files that run at once share the list of tabs, so a counter would name them alike.
const newName = () => `tab-${randomUUID()}`;
const opened = new Set<string>();

/** Closes the tabs of earlier tests, which would go on answering to changes. */
export async function closeDraftTabs(): Promise<void> {
  await Promise.all([...opened].map((name) => commands.realTab(name, { type: "close" })));
  opened.clear();
}

/** Another real tab of this browser, with the app's draft store and nothing else. */
function draftTab(name: string, ref: ScopedThreadRef) {
  opened.add(name);
  /** Runs there with the store's actions as `store`, and the draft's `ref` and `key`. */
  const run = <A>(body: string, arg: unknown = null) =>
    commands.realTab(name, {
      type: "run",
      body: `const ref = ${JSON.stringify(ref)}; const key = ${JSON.stringify(scopedThreadKey(ref))};
        const store = app.useComposerDraftStore.getState(); ${body}`,
      arg,
    }) as Promise<A>;
  return {
    name,
    ref,
    run,
    act: (type: "reload" | "freeze" | "wake" | "kill" | "close") => {
      if (type === "kill" || type === "close") opened.delete(name);
      return commands.realTab(name, { type });
    },
    type: (text: string) => run("store.setPrompt(ref, arg);", text),
    save: () => run("app.saveComposerDrafts();"),
    send: () => run("store.clearComposerContent(ref);"),
    /**
     * Resolves once this page has what the tab wrote until now. Each tab reads its own copy of the
     * storage, which gets another tab's changes later but in their order, so a last one marks them.
     */
    writesArrived: async () => {
      const mark = newName();
      const arrived = new Promise<void>((resolve) => {
        const onStorage = ({ key }: StorageEvent) => {
          if (key !== mark) return;
          window.removeEventListener("storage", onStorage);
          resolve();
        };
        window.addEventListener("storage", onStorage);
      });
      await run("localStorage.setItem(arg, ''); localStorage.removeItem(arg);", mark);
      await arrived;
    },
    /** Nothing may change in the composer until this closes. */
    openMenu: () =>
      run("document.body.append(Object.assign(document.createElement('p'), { role: 'menu' }));"),
    /** What Send asks first. */
    maySend: () => run<boolean>("return app.isComposerDraftCurrent(ref);"),
    text: () => run<string>("return store.getComposerDraft(ref)?.prompt ?? '';"),
    offered: () =>
      run<string | null>(
        "return app.useDraftVersionStore.getState().offered[key]?.content.prompt ?? null;",
      ),
  };
}
export type DraftTab = ReturnType<typeof draftTab>;

export async function openDraftTab(ref: ScopedThreadRef): Promise<DraftTab> {
  const name = newName();
  await commands.realTab(name, { type: "open" });
  return draftTab(name, ref);
}

/** What the browser's "Duplicate tab" does. */
export async function duplicateDraftTab(from: DraftTab): Promise<DraftTab> {
  const name = newName();
  await commands.realTab(name, { type: "duplicate", from: from.name });
  return draftTab(name, from.ref);
}
