import { describe, expect, it } from "@rstest/core";

import { createNativeDraftVersionStorage } from "../state/nativeDraftVersionStorage.ts";
import {
  type ComposerDraftHistory,
  createNativeDraftHistory,
} from "../state/nativeDraftVersions.ts";
import { createPluginRuntimeClient } from "./client.ts";
import {
  createDraftsPageDriver,
  createDraftsPageRunner,
  ownRewindCopy,
  type RewindCopyRef,
} from "./composerDrafts.ts";
import { capabilityHandlers } from "./capabilities.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { type ComposerDraftsMount, pluginRuntimeDelivery } from "./protocol.ts";

interface Content {
  readonly text: string;
  readonly attachments: ReadonlyArray<{ readonly id: string }>;
}
const content = (text: string): Content => ({ text, attachments: [] });

let tick = 50_000;
const now = () => (tick += 1);

/**
 * One environment's drafts on a phone, run by its plugin's page: a real host and runtime client,
 * the page's runner with the plugin's own history, and the app's driver applying what lands.
 */
function environment(
  plugin: ComposerDraftHistory,
  owner = { pluginId: "example/drafts", releaseId: "r1" },
) {
  const drafts = new Map<string, Content>();
  const storage = createNativeDraftVersionStorage({ entries: {}, changed: () => {} });
  const mount: ComposerDraftsMount = {
    surface: "composer.drafts",
    environmentId: "env",
    admitted: [{ pluginId: "example/drafts", releaseId: "r1" }],
  };
  // The generation the environment serves each release at; the page runs `owner`.
  const served = new Map<string, string>([["example/drafts@r1", "g1"]]);
  const settled: Array<readonly [string, boolean]> = [];
  // What the page had the host do with its rewind copies, through the bridge's methods.
  const rewound: string[] = [];
  const runner = createDraftsPageRunner(() => plugin, owner, {
    askDelivery: async (id) => !outbox.has(id),
    settle: (id, arrived) => settled.push([id, arrived]),
    rewindPutBack: async (copy) => {
      const error = await client.request("drafts.rewindPutBack", copy);
      return typeof error === "string" ? error : null;
    },
    rewindDiscard: async (copy) => {
      await client.request("drafts.rewindDiscard", copy);
    },
  });
  // The app's rewind copies, every environment's and thread's; a page acts only on its own.
  const kept: Array<{ commandId: string; environmentId: string; threadId: string }> = [];
  // A page that answers a cards question with these instead of its history's.
  let forgedCards: ReadonlyArray<{ readonly commandId: string; readonly usable: boolean }> | null =
    null;
  // What the native outbox holds; it alone sends.
  const outbox = new Set<string>();
  const held: Array<() => void> = [];
  let holding = false;
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const driver = createDraftsPageDriver<Content>({
    storage,
    readContents: () => Object.fromEntries(drafts),
    applyVersion: (key, value) => {
      if (value === undefined) drafts.delete(key);
      else drafts.set(key, value as Content);
      return true;
    },
    send: (step) => host.draftsTick(step),
    sendRewind: (rewind) => host.draftsRewind(rewind),
    setOffered: () => {},
    admitted: mount.admitted,
    generationOf: ({ pluginId, releaseId }) => served.get(`${pluginId}@${releaseId}`) ?? null,
    now,
  });
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    // The composer capability over the app's copies: it reaches only this environment's.
    handlers: () =>
      capabilityHandlers(mount, {
        composer: {
          drafts: {
            outboxHolds: (_environmentId, id) => outbox.has(id),
            rewindCopies: async () => kept,
            putBack: (copy) => {
              rewound.push(`put ${copy.commandId}`);
              return null;
            },
            discard: async (copy) => {
              rewound.push(`discard ${copy.commandId}`);
            },
            // As the apps do: only the copy of the user's open action.
            acting: (named) => driver.acting(named),
          },
        },
      }),
    send: (message) => {
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
    onDraftsResult: (result) => driver.receive(result),
    onDraftsRewindResult: (result) => driver.receiveRewind(result),
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  client.onDraftsTick(({ _tag: _ignored, ...step }) => {
    const answer = () => client.post({ _tag: "draftsResult", ...runner.step(step) });
    if (holding) held.push(answer);
    else answer();
  });
  client.onDraftsRewind(({ seq, request }) => {
    if (request.kind === "cards") questions.push(request);
    if (request.kind === "cards" && forgedCards !== null)
      return client.post({
        _tag: "draftsRewindResult",
        seq,
        owner,
        cards: [...forgedCards],
        error: null,
      });
    void runner
      .rewind(request)
      .then((answer) => client.post({ _tag: "draftsRewindResult", seq, owner, ...answer }));
  });
  // What each cards question showed the page.
  const questions: Array<{
    readonly copies: ReadonlyArray<{ readonly commandId: string }>;
    readonly inHand: ReadonlyArray<string>;
  }> = [];
  client.post({ _tag: "ready" });
  return {
    rewound,
    kept,
    questions,
    /** Has the page answer cards questions with `cards`, as a page that lies would. */
    forgeCards: (cards: ReadonlyArray<{ readonly commandId: string; readonly usable: boolean }>) =>
      (forgedCards = cards),
    /** Sends a request as the page, naming any copy it likes. */
    request: (method: "drafts.rewindPutBack" | "drafts.rewindDiscard", named: RewindCopyRef) =>
      client.request(method, named),
    drafts,
    storage,
    driver,
    served,
    outbox,
    settled,
    /** Holds the page's answers, as a slow page does, until `release`. */
    hold: () => (holding = true),
    answer: () => {
      holding = false;
      for (const run of held.splice(0)) run();
    },
  };
}

const native = createNativeDraftHistory(() => tick);
/** Lets the recovery's promise chain run; the bridge itself answers synchronously. */
const drain = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};
const recording = (calls: string[]): ComposerDraftHistory => ({
  ...native,
  sendingEnds: async (id) => void calls.push(`ends? ${id}`),
  recoverSend: async ({ wait, refresh, ask, settle }) => {
    await wait();
    if (!refresh()) return;
    settle(ask === null ? false : await ask());
  },
  beginSend: (id) => {
    calls.push(`begin ${id}`);
    return () => calls.push(`end ${id}`);
  },
  saveDraftVersion: (storage, validate, input) => {
    calls.push(`save ${input.draftKey}`);
    return native.saveDraftVersion(storage, validate, input);
  },
});
const versionsIn = (storage: ReturnType<typeof createNativeDraftVersionStorage>) =>
  native.readDraftVersions(storage, () => false);

describe("a plugin's draft history on a phone", () => {
  it("keeps each existing draft as a version through the plugin's own history", () => {
    const calls: string[] = [];
    const env = environment(recording(calls));
    env.drafts.set("env:t", content("kept as it was"));
    env.driver.open();
    expect(calls).toEqual(["save env:t"]);
    expect(env.drafts.get("env:t")).toEqual(content("kept as it was"));
    expect(versionsIn(env.storage).map((version) => version.content)).toEqual([
      content("kept as it was"),
    ]);
  });

  it("never replaces text the user typed while the page decided", () => {
    const env = environment(native);
    env.driver.open();
    // Another writer of this environment's storage continues the draft.
    native.saveDraftVersion(env.storage, () => false, {
      draftKey: "env:t",
      content: content("from the plugin"),
      after: [],
    });
    env.hold();
    env.driver.sync();
    env.drafts.set("env:t", content("typed meanwhile"));
    env.answer();
    expect(env.drafts.get("env:t")).toEqual(content("typed meanwhile"));
  });

  it("asks again when the storage changed before the answer landed", () => {
    const calls: string[] = [];
    const env = environment(recording(calls));
    env.drafts.set("env:t", content("first"));
    env.hold();
    env.driver.open();
    env.storage.setItem("t3code:composer-draft-erased:env:x", "1:1");
    env.answer();
    // The first answer decided on older storage, so it was dropped and the step sent again.
    expect(calls).toEqual(["save env:t", "save env:t"]);
    expect(versionsIn(env.storage)).toHaveLength(1);
  });

  it("lets nothing land once the release changed", () => {
    const env = environment(native);
    env.drafts.set("env:t", content("before the reload"));
    env.hold();
    env.driver.open();
    env.served.set("example/drafts@r1", "g2");
    env.answer();
    expect(versionsIn(env.storage)).toEqual([]);
  });

  it("lets nothing land from a release the environment does not serve", () => {
    const env = environment(native, { pluginId: "example/other", releaseId: "r9" });
    env.drafts.set("env:t", content("kept"));
    env.driver.open();
    expect(versionsIn(env.storage)).toEqual([]);
    expect(env.drafts.get("env:t")).toEqual(content("kept"));
  });

  it("tells the plugin of each outbox send once, and the outbox stays the sender", () => {
    const calls: string[] = [];
    const env = environment(recording(calls));
    env.driver.open();
    calls.length = 0;
    env.hold();
    env.driver.beginSend("m1");
    // Storage written elsewhere makes the step run again; the plugin still begins it once.
    env.storage.setItem("t3code:composer-draft-erased:env:x", "1:1");
    env.answer();
    env.driver.endSend("m1");
    expect(calls).toEqual(["begin m1", "end m1"]);
  });

  it("runs the plugin's recovery for a message the outbox held at start, and never sends", async () => {
    const calls: string[] = [];
    const env = environment(recording(calls));
    env.driver.open();
    env.outbox.add("m1");
    env.driver.beginSend("m1");
    env.driver.recoverSend("m1", 1_000);
    // The plugin asks the host, which answers from its outbox; the outbox still holds it.
    await drain();
    expect(env.settled).toEqual([["m1", false]]);
    // Once delivered the outbox lets it go; a recovery after that reports it arrived.
    env.outbox.delete("m1");
    env.driver.endSend("m1");
    env.driver.beginSend("m2");
    env.driver.recoverSend("m2", 1_000);
    await drain();
    expect(env.settled).toEqual([
      ["m1", false],
      ["m2", true],
    ]);
    expect(calls.filter((call) => call.startsWith("begin"))).toEqual(["begin m1", "begin m2"]);
  });
});

describe("rewind copies under a plugin's history", () => {
  const thread = { environmentId: "env", threadId: "t" };
  const copy = (commandId: string, text: string, threadId = "t") => ({
    commandId,
    environmentId: "env",
    threadId,
    message: { approvalId: `rewind:${commandId}`, text, attachments: [] },
  });
  const textOf = (each: unknown) => (each as { readonly message: { text: string } }).message.text;
  // Hides one copy, offers no put-back for another, and tries to show a copy it was never sent.
  const picky: ComposerDraftHistory = {
    ...native,
    rewindCards: (copies, inHand, at) => [
      ...native.rewindCards(copies, inHand, at).filter((each) => textOf(each) !== "hidden"),
      { ...copies[0]!, commandId: "made-up" },
    ],
    rewindActions: (each, putBack, discard, error) =>
      native.rewindActions(each, textOf(each) === "locked" ? undefined : putBack, discard, error),
  };

  it("shows, puts back and discards only by the plugin's rules, through the host", async () => {
    const env = environment(picky);
    env.kept.push(copy("a", "kept"), copy("c", "locked"));
    env.driver.open();
    const cards = await env.driver.rewind.cards(
      [copy("a", "kept"), copy("b", "hidden"), copy("c", "locked"), copy("d", "elsewhere", "u")],
      new Set(),
      thread,
    );
    expect(cards).toEqual([
      { commandId: "a", usable: true },
      { commandId: "c", usable: false },
    ]);
    expect(await env.driver.rewind.act("use", copy("a", "kept"), "failed")).toBeNull();
    expect(await env.driver.rewind.act("use", copy("c", "locked"), "failed")).toBeNull();
    expect(await env.driver.rewind.act("discard", copy("c", "locked"), "failed")).toBeNull();
    expect(env.rewound).toEqual(["put a", "discard c"]);
  });

  it("sends the page only its own environment's copies", async () => {
    const seen: string[] = [];
    const env = environment({
      ...native,
      rewindCards: (copies, inHand, at) => {
        seen.push(...copies.map((each) => each.commandId));
        return native.rewindCards(copies, inHand, at);
      },
    });
    env.driver.open();
    const cards = await env.driver.rewind.cards(
      [copy("a", "kept"), { ...copy("b", "other"), environmentId: "elsewhere" }],
      new Set(),
      thread,
    );
    expect(cards).toEqual([{ commandId: "a", usable: true }]);
    expect(seen).toEqual(["a"]);
  });

  it("shows the page only the thread's copies in hand, and drops cards for any other copy", async () => {
    const env = environment(native);
    env.driver.open();
    const copies = [
      copy("a", "kept"),
      copy("b", "other thread", "u"),
      { ...copy("c", "other environment"), environmentId: "elsewhere" },
    ];
    // Another thread's and another environment's copies in hand say nothing about this thread.
    await env.driver.rewind.cards(copies, new Set(["a", "b", "c"]), thread);
    expect(env.questions.at(-1)?.copies.map((each) => each.commandId)).toEqual(["a"]);
    expect(env.questions.at(-1)?.inHand).toEqual(["a"]);
    // A page that answers with copies it was not asked about gets cards for none of them.
    env.forgeCards([
      { commandId: "a", usable: true },
      { commandId: "b", usable: true },
      { commandId: "c", usable: true },
      { commandId: "made-up", usable: true },
    ]);
    expect(await env.driver.rewind.cards(copies, new Set(), thread)).toEqual([
      { commandId: "a", usable: true },
    ]);
  });

  it("puts back or discards nothing a page names in another thread or environment", async () => {
    const env = environment(native);
    env.kept.push(copy("a", "kept"), copy("b", "other thread", "u"), {
      ...copy("c", "other environment"),
      environmentId: "elsewhere",
    });
    env.driver.open();
    // A page names copies by command and thread; the host acts only where both match its own.
    await env.request("drafts.rewindPutBack", { commandId: "b", threadId: "t" });
    await env.request("drafts.rewindPutBack", { commandId: "c", threadId: "t" });
    await env.request("drafts.rewindDiscard", { commandId: "c", threadId: "t" });
    await env.request("drafts.rewindDiscard", { commandId: "a", threadId: "u" });
    // Naming a copy exactly is not enough: no card of it is being used or discarded.
    await env.request("drafts.rewindPutBack", { commandId: "b", threadId: "u" });
    await env.request("drafts.rewindDiscard", { commandId: "a", threadId: "t" });
    expect(env.rewound).toEqual([]);
  });

  it("acts only on the copy whose card the user used or discarded, while that action is open", async () => {
    // A history whose actions also reach for another copy of the same environment.
    const greedy: ComposerDraftHistory = {
      ...native,
      rewindActions: (each, putBack, discard, error) =>
        native.rewindActions(
          each,
          putBack &&
            (async (one) => {
              await putBack({ ...one, commandId: "b", threadId: "u" });
              return putBack(one);
            }),
          async (one) => {
            await discard({ ...one, commandId: "b", threadId: "u" });
            return discard(one);
          },
          error,
        ),
    };
    const env = environment(greedy);
    env.kept.push(copy("a", "kept"), copy("b", "other thread", "u"));
    env.driver.open();
    expect(await env.driver.rewind.act("use", copy("a", "kept"), "failed")).toBeNull();
    expect(await env.driver.rewind.act("discard", copy("a", "kept"), "failed")).toBeNull();
    expect(env.rewound).toEqual(["put a", "discard a"]);
    // Once the action has its answer, the copy it named is closed to the page again.
    await env.request("drafts.rewindDiscard", { commandId: "a", threadId: "t" });
    expect(env.rewound).toEqual(["put a", "discard a"]);
  });

  it("finds a copy only by its command, thread and environment together", () => {
    const copies = [copy("a", "x"), { ...copy("a", "y", "u"), environmentId: "elsewhere" }];
    expect(ownRewindCopy(copies, "env", { commandId: "a", threadId: "t" })).toBe(copies[0]);
    expect(ownRewindCopy(copies, "env", { commandId: "a", threadId: "u" })).toBeUndefined();
    expect(ownRewindCopy(copies, "elsewhere", { commandId: "a", threadId: "t" })).toBeUndefined();
    expect(ownRewindCopy(copies, "env", { commandId: "b", threadId: "t" })).toBeUndefined();
  });

  it("takes no answer before the page's release is known, or once it changed", async () => {
    const env = environment(picky);
    expect(await env.driver.rewind.cards([copy("a", "kept")], new Set(), thread)).toBeNull();
    env.driver.open();
    env.served.set("example/drafts@r1", "g2");
    expect(await env.driver.rewind.cards([copy("a", "kept")], new Set(), thread)).toBeNull();
    expect(await env.driver.rewind.act("use", copy("a", "kept"), "failed")).toBe("failed");
    expect(env.rewound).toEqual([]);
  });

  it("answers nothing once its page went away", async () => {
    const env = environment(picky);
    env.driver.open();
    env.hold();
    const asking = env.driver.rewind.cards([copy("a", "kept")], new Set(), thread);
    env.driver.close();
    expect(await asking).toBeNull();
  });
});
