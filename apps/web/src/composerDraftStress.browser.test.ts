import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, rs } from "@rstest/core";

import { openDraftTab } from "../test/draftTab";
import { visibleDraftVersions } from "./composerDraftRules";
import { draftHistory } from "./composerDraftHistory";
import { isSentMessage } from "./composerDraftVersions";

const environmentId = EnvironmentId.make("environment");
const ROUNDS = 100;
const threads = Array.from({ length: 5 }, (_, index) => ThreadId.make(`thread-${index}`));

// Two processes that read, change and write one record lose each other's changes. Here both tabs
// type in the same thread at once, round after round. Each save reads every draft, so a few threads
// typed in often keep a slow machine quick. A change is lost when no version has its words.
it("two real tabs that type in the same threads at once lose none of 200 changes", async () => {
  localStorage.clear();
  const ref = { environmentId, threadId: threads[0]! };
  const tabs = [await openDraftTab(ref), await openDraftTab(ref)];
  await Promise.all(
    tabs.map((tab, index) =>
      tab.run(
        `const { word, threads, rounds } = arg;
        // Each round starts once both tabs reached it. The answer is for a tab that listened late.
        const channel = new BroadcastChannel("draft-stress");
        let own = -1, other = -1, start = () => {};
        channel.onmessage = ({ data }) => {
          other = Math.max(other, data.round);
          if (!data.isAnswer) channel.postMessage({ round: own, isAnswer: true });
          if (other >= own) start();
        };
        for (let round = 0; round < rounds; round += 1) {
          own = round;
          const bothHere = new Promise((resolve) => { start = resolve; });
          channel.postMessage({ round });
          if (other < round) await bothHere;
          const thread = { ...ref, threadId: threads[round % threads.length] };
          const before = store.getComposerDraft(thread)?.prompt ?? "";
          store.setPrompt(thread, (before + " " + word + round + ".").trim());
          app.saveComposerDrafts();
        }
        channel.close();`,
        { word: index === 0 ? "A" : "B", threads, rounds: ROUNDS },
      ),
    ),
  );
  // What another process wrote last reaches this page a little later.
  await rs.waitFor(() => {
    const versions = draftHistory().readDraftVersions(localStorage, isSentMessage);
    const texts = threads.map((threadId) =>
      visibleDraftVersions(versions, scopedThreadKey({ environmentId, threadId })).map(
        ({ content }) => (content as { prompt: string }).prompt,
      ),
    );
    const changes = Array.from({ length: ROUNDS }, (_, round) => [`A${round}.`, `B${round}.`]);
    const lost = changes.flatMap((words, round) =>
      words.filter((word) => !texts[round % threads.length]!.some((text) => text.includes(word))),
    );
    expect(lost).toEqual([]);
    // Otherwise the tabs never met, and this proved nothing.
    expect(texts.filter((kept) => kept.length > 1).length).toBeGreaterThan(0);
  });
});
