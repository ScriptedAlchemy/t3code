import { describe, expect, it } from "@rstest/core";

import { createNativeDraftVersionStorage } from "../state/nativeDraftVersionStorage.ts";
import {
  type ComposerDraftHistory,
  createNativeDraftHistory,
} from "../state/nativeDraftVersions.ts";
import { createPluginRuntimeClient } from "./client.ts";
import { createDraftsPageDriver, createDraftsPageRunner } from "./composerDrafts.ts";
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
    rewindPutBack: async (commandId) => {
      const error = await client.request("drafts.rewindPutBack", { commandId });
      return typeof error === "string" ? error : null;
    },
    rewindDiscard: async (commandId) => {
      await client.request("drafts.rewindDiscard", { commandId });
    },
  });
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
    handlers: () => ({
      "drafts.rewindPutBack": async ({ commandId }: { readonly commandId: string }) => {
        rewound.push(`put ${commandId}`);
        return null;
      },
      "drafts.rewindDiscard": async ({ commandId }: { readonly commandId: string }) => {
        rewound.push(`discard ${commandId}`);
        return null;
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
    void runner
      .rewind(request)
      .then((answer) => client.post({ _tag: "draftsRewindResult", seq, owner, ...answer }));
  });
  client.post({ _tag: "ready" });
  return {
    rewound,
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
