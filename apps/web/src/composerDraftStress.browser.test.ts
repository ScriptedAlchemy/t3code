import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { openDraftTab } from "../test/draftTab";
import { visibleDraftVersions } from "./composerDraftRules";
import { readDraftVersions } from "./composerDraftVersions";

const environmentId = EnvironmentId.make("environment");
const threads = Array.from({ length: 400 }, (_, index) => ThreadId.make(`thread-${index}`));

// Two processes that read, change and write one record lost 117 of 800 changes. Here both tabs type
// in the same 400 threads as fast as they can. Speed changes only how often they meet, so a slow
// machine cannot fail this. A change is lost when no version has its words.
it("two real tabs that type in the same threads at once lose none of 800 changes", async () => {
  localStorage.clear();
  const ref = { environmentId, threadId: threads[0]! };
  const tabs = [await openDraftTab(ref), await openDraftTab(ref)];
  await Promise.all(
    tabs.map((tab, index) =>
      tab.run(
        `const { word, threads } = arg;
        // Hears of the other tab now and then, without a timer, which hidden tabs slow down.
        const { port1, port2 } = new MessageChannel();
        const pause = () => new Promise((resolve) => { port1.onmessage = resolve; port2.postMessage(0); });
        for (const [index, threadId] of threads.entries()) {
          const thread = { ...ref, threadId };
          const before = store.getComposerDraft(thread)?.prompt ?? "";
          store.setPrompt(thread, (before + " " + word + index + ".").trim());
          app.saveComposerDrafts();
          if (Math.random() < 0.5) await pause();
        }`,
        { word: index === 0 ? "A" : "B", threads },
      ),
    ),
  );
  // What another process wrote last reaches this page a little later.
  await vi.waitFor(() => {
    const versions = readDraftVersions(localStorage);
    const texts = threads.map((threadId) =>
      visibleDraftVersions(versions, scopedThreadKey({ environmentId, threadId })).map(
        ({ content }) => (content as { prompt: string }).prompt,
      ),
    );
    const lost = texts.flatMap((kept, index) =>
      [`A${index}.`, `B${index}.`].filter((words) => !kept.some((text) => text.includes(words))),
    );
    expect(lost).toEqual([]);
    // Otherwise the tabs never met, and this proved nothing.
    expect(texts.filter((kept) => kept.length > 1).length).toBeGreaterThan(0);
  });
});
