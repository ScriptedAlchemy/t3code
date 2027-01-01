import type { ComposerDraftHistory, DraftVersion } from "@t3tools/plugin-api/ui";

import type { DraftVersionContent } from "../state/draftVersionSync.ts";
import type {
  DraftVersionPartition,
  RewindCardCopy,
  RewindQuestions,
} from "../state/nativeDraftVersionPartitions.ts";
import {
  createNativeDraftVersions,
  type NativeDraftVersion,
} from "../state/nativeDraftVersions.ts";
import type { DraftVersionStorage } from "../state/savedDrafts.ts";
import { featureContributionGeneration } from "./admission.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import {
  draftShowApplies,
  draftWritesApply,
  draftsDriverLive,
  rewindAnswerApplies,
  takesDraftsResult,
} from "./draftsRules.ts";
import type {
  DraftsOp,
  DraftsResult,
  DraftsRewind,
  DraftsRewindResult,
  DraftsTick,
} from "./protocol.ts";

/**
 * The page's end of a drafts mount: web's draft-version engine running the selected plugin's own
 * history, over a copy of the storage and drafts the host sends with each step. It keeps its engine
 * between steps, as a web page keeps it between syncs, and reports what each step wrote and showed.
 */
export function createDraftsPageRunner(
  history: () => ComposerDraftHistory,
  owner: { readonly pluginId: string; readonly releaseId: string },
  host: {
    /** Asks the native client whether its outbox no longer holds a message. */
    readonly askDelivery: (id: string) => Promise<boolean>;
    /** Reports how the history's recovery of a message ended; the outbox still decides. */
    readonly settle: (id: string, arrived: boolean) => void;
    /** Has the host put a rewind copy back; answers the error to show, or null. */
    readonly rewindPutBack: (copy: RewindCopyRef) => Promise<string | null>;
    /** Has the host remove a rewind copy; rejects when it could not. */
    readonly rewindDiscard: (copy: RewindCopyRef) => Promise<void>;
  },
) {
  // The host acts only on the copy the request names by command and thread, never another's.
  const ref = ({ commandId, threadId }: RewindCardCopy): RewindCopyRef => ({ commandId, threadId });
  const actionsFor = (plugin: ComposerDraftHistory, copy: RewindCardCopy, failed: string) =>
    plugin.rewindActions(
      copy,
      (each) => host.rewindPutBack(ref(each)),
      (each) => host.rewindDiscard(ref(each)),
      () => failed,
    );
  let entries = new Map<string, string>();
  let writes = new Map<string, string | null>();
  let drafts: Record<string, unknown> = {};
  let shown: Array<{ readonly key: string; readonly content: unknown }> = [];
  let offered: Readonly<Record<string, unknown>> = {};
  let now = 0;
  // The release each send in the client's outbox holds, from the history's own `beginSend`.
  const sends = new Map<string, () => void>();
  // The recovery the history runs for each message the outbox held when the app started.
  const recovering = new Map<string, AbortController>();
  const storage: DraftVersionStorage = {
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      if (entries.get(key) === value) return;
      entries.set(key, String(value));
      writes.set(key, String(value));
    },
    removeItem: (key) => {
      if (entries.delete(key)) writes.set(key, null);
    },
  };
  const engine = createNativeDraftVersions<unknown, DraftVersionContent>({
    storage,
    history,
    contentOf: (content) => content as DraftVersionContent,
    readDrafts: () => drafts,
    applyVersion: (key, content) => {
      shown.push({ key, content: content ?? null });
      if (content === undefined) delete drafts[key];
      else drafts[key] = content;
      return true;
    },
    belongsToEnvironment: () => true,
    now: () => now,
    // A version that waits for the user is taken by the host's next step.
    defer: () => () => {},
    publish: (state) => (offered = state.offered),
  });
  return {
    /**
     * Answers a question about the host's rewind copies with the history's own rules. It can show
     * only copies the host sent, and puts back or discards only through the host.
     */
    async rewind(
      request: DraftsRewind["request"],
    ): Promise<Pick<DraftsRewindResult, "cards" | "error">> {
      const plugin = history();
      if (request.kind === "cards") {
        const sent = new Map(request.copies.map((copy) => [copy.commandId, copy]));
        const cards = new Map<string, { readonly commandId: string; readonly usable: boolean }>();
        for (const shown of plugin.rewindCards(
          request.copies,
          new Set(request.inHand),
          request.thread,
        )) {
          const copy = sent.get(shown?.commandId);
          if (copy === undefined || cards.has(copy.commandId)) continue;
          cards.set(copy.commandId, {
            commandId: copy.commandId,
            usable: actionsFor(plugin, copy, "").onUse !== undefined,
          });
        }
        return { cards: [...cards.values()], error: null };
      }
      const actions = actionsFor(plugin, request.copy, request.failed);
      if (request.kind === "use")
        return { cards: null, error: actions.onUse ? await actions.onUse() : null };
      return { cards: null, error: await actions.onDiscard() };
    },
    step(tick: DraftsTick): DraftsResult {
      entries = new Map(Object.entries(tick.entries));
      writes = new Map();
      drafts = { ...tick.drafts };
      shown = [];
      now = tick.now;
      const { op } = tick;
      if (op.kind === "beginSend") {
        // A step asked again after a rejected answer must not begin the same send twice.
        if (!sends.has(op.id)) sends.set(op.id, history().beginSend(op.id));
      } else if (op.kind === "endSend") {
        sends.get(op.id)?.();
        sends.delete(op.id);
        recovering.get(op.id)?.abort();
        recovering.delete(op.id);
      } else if (op.kind === "recoverSend") {
        if (!recovering.has(op.id)) {
          const controller = new AbortController();
          recovering.set(op.id, controller);
          const { id } = op;
          const plugin = history();
          // The plugin's own recovery decides; the outbox, not this page, sends the message.
          void plugin
            .recoverSend({
              signal: controller.signal,
              timeout: op.timeout,
              wait: () => plugin.sendingEnds(id, controller.signal),
              // The outbox still holds it as long as no `endSend` came for it.
              refresh: () => sends.has(id),
              // The native client follows the message itself; nothing to watch here.
              watch: () => {},
              ask: () => host.askDelivery(id),
              settle: (arrived) => {
                if (!controller.signal.aborted) host.settle(id, arrived);
              },
            })
            .catch(() => undefined)
            .finally(() => {
              if (recovering.get(id) === controller) recovering.delete(id);
            });
        }
      } else runOp(engine, op);
      return { seq: tick.seq, owner, writes: Object.fromEntries(writes), shown, offered };
    },
  };
}

function runOp(engine: ReturnType<typeof createNativeDraftVersions>, op: DraftsOp) {
  switch (op.kind) {
    // Sends are told to the history itself, beside the engine.
    case "beginSend":
    case "endSend":
    case "recoverSend":
      return;
    case "open":
      return engine.open();
    case "sync":
      return engine.sync();
    case "edited":
      engine.edited();
      return engine.sync();
    case "showOther":
      return void engine.showOther(op.key, op.id);
    case "discard":
      return engine.discard(op.key, op.id);
    case "erase":
      return engine.erase(op.keys);
  }
}

const isVersion = (value: unknown): value is DraftVersion =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { id?: unknown }).id === "string" &&
  typeof (value as { draftKey?: unknown }).draftKey === "string";

/**
 * The host's end of a drafts mount: one environment's versions decided by its plugin's page. Each
 * step goes with the drafts and storage as they are; the answer lands only on the same storage
 * and only over composers that did not change, and nothing lands once the release changed. A
 * step the user asked for is sent again when its answer could not land.
 */
export function createDraftsPageDriver<Content extends DraftVersionContent>(input: {
  readonly storage: DraftVersionStorage & {
    readonly entries: () => Readonly<Record<string, string>>;
    readonly revision: () => number;
  };
  /** This environment's drafts, as their versions would hold them. */
  readonly readContents: () => Readonly<Record<string, unknown>>;
  readonly applyVersion: (key: string, content: unknown) => boolean;
  readonly send: (tick: DraftsTick) => void;
  /** Sends the page a question about the host's rewind copies. */
  readonly sendRewind: (rewind: DraftsRewind) => void;
  readonly setOffered: (offered: Readonly<Record<string, NativeDraftVersion<Content>>>) => void;
  /** The releases the page may run, as the mount lists them. */
  readonly admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>;
  /** The generation the environment serves a release at now; null when it does not serve it. */
  readonly generationOf: (owner: {
    readonly pluginId: string;
    readonly releaseId: string;
  }) => string | null;
  readonly now: () => number;
}): DraftVersionPartition<Content> & {
  readonly rewind: RewindQuestions;
  readonly receive: (result: DraftsResult) => void;
  readonly receiveRewind: (result: DraftsRewindResult) => void;
  /** Whether the user's action on this copy is open now; the host acts on no copy at a page's own word. */
  readonly acting: (named: RewindCopyRef) => boolean;
  /** The page is gone: questions still open get no answer. */
  readonly close: () => void;
} {
  // The page names the release it runs; the first answer pins it and its generation.
  let started: { readonly releaseId: string; readonly generation: string } | null = null;
  let owner: { readonly pluginId: string; readonly releaseId: string } | null = null;
  const current = () => {
    if (owner === null) return null;
    const generation = input.generationOf(owner);
    return generation === null
      ? null
      : { releaseId: `${owner.pluginId}@${owner.releaseId}`, generation };
  };
  let seq = 0;
  let inflight: {
    readonly seq: number;
    readonly op: DraftsOp;
    readonly revision: number;
    readonly drafts: Readonly<Record<string, unknown>>;
    /** Each admitted release's generation when the step went, so a reload before the answer counts. */
    readonly generations: ReadonlyMap<string, string | null>;
  } | null = null;
  const queue: DraftsOp[] = [];
  let offered: Readonly<Record<string, NativeDraftVersion<Content>>> = {};
  // Before any answer nothing has landed, so steps may go; after one, only the pinned release counts.
  const live = () => started === null || draftsDriverLive(started, current());

  const pump = () => {
    if (inflight !== null || !live()) return;
    const op = queue.shift();
    if (!op) return;
    const drafts = input.readContents();
    seq += 1;
    const generations = new Map(
      input.admitted.map((release) => [
        `${release.pluginId}@${release.releaseId}`,
        input.generationOf(release),
      ]),
    );
    inflight = { seq, op, revision: input.storage.revision(), drafts, generations };
    input.send({ seq, op, drafts, entries: input.storage.entries(), now: input.now() });
  };
  let rewindSeq = 0;
  const asked = new Map<number, (result: DraftsRewindResult | null) => void>();
  // Only the release that pinned the driver answers, and only while it is live; else no answer.
  const ask = (request: DraftsRewind["request"]) =>
    new Promise<DraftsRewindResult | null>((resolve) => {
      if (owner === null || !live()) return resolve(null);
      rewindSeq += 1;
      asked.set(rewindSeq, resolve);
      input.sendRewind({ seq: rewindSeq, request });
    });
  // The copies whose card the user used or discarded, until the page answers.
  const acts = new Map<string, number>();
  const actKey = ({ commandId, threadId }: RewindCopyRef) => JSON.stringify([commandId, threadId]);
  const sent = ({ commandId, environmentId, threadId, message }: RewindCardCopy) => ({
    commandId,
    environmentId,
    threadId,
    message,
  });
  const enqueue = (op: DraftsOp) => {
    // Repeated syncs collapse: the next one reads the drafts as they are then.
    const last = queue.at(-1);
    if (op.kind === "sync" && (last?.kind === "sync" || last?.kind === "edited")) return pump();
    queue.push(op);
    pump();
  };
  return {
    open: () => enqueue({ kind: "open" }),
    sync: () => enqueue({ kind: "sync" }),
    edited: () => enqueue({ kind: "edited" }),
    showOther: (key, id) => enqueue({ kind: "showOther", key, id }),
    discard: (key, id) => enqueue({ kind: "discard", key, id }),
    erase: (keys) => enqueue({ kind: "erase", keys: [...keys] }),
    beginSend: (id) => enqueue({ kind: "beginSend", id }),
    endSend: (id) => enqueue({ kind: "endSend", id }),
    recoverSend: (id, timeout) => enqueue({ kind: "recoverSend", id, timeout }),
    offered: () => offered,
    rewind: {
      // A page hears only of the thread's own copies, and which of them are in hand; the app keeps
      // every environment's. Cards it answers for any other copy are dropped.
      cards: async (copies, inHand, thread) => {
        const scoped = copies.filter((copy) => inRewindScope(copy, thread));
        const ids = new Set(scoped.map((copy) => copy.commandId));
        const answer = await ask({
          kind: "cards",
          copies: scoped.map(sent),
          inHand: [...inHand].filter((commandId) => ids.has(commandId)),
          thread: { environmentId: thread.environmentId, threadId: thread.threadId },
        });
        return answer?.cards?.filter((card) => ids.has(card.commandId)) ?? null;
      },
      act: async (kind, copy, failed) => {
        const key = actKey(copy);
        acts.set(key, (acts.get(key) ?? 0) + 1);
        try {
          const answer = await ask({ kind, copy: sent(copy), failed });
          return answer === null ? failed : answer.error;
        } finally {
          const left = (acts.get(key) ?? 1) - 1;
          if (left === 0) acts.delete(key);
          else acts.set(key, left);
        }
      },
    },
    acting: (named) => acts.has(actKey(named)),
    receiveRewind: (result) => {
      const resolve = asked.get(result.seq);
      if (resolve === undefined) return;
      asked.delete(result.seq);
      const pinned = owner === null ? null : `${owner.pluginId}@${owner.releaseId}`;
      const answered = `${result.owner.pluginId}@${result.owner.releaseId}`;
      resolve(rewindAnswerApplies(pinned, answered, live()) ? result : null);
    },
    close: () => {
      for (const resolve of asked.values()) resolve(null);
      asked.clear();
    },
    receive: (result) => {
      if (inflight === null || !takesDraftsResult(inflight.seq, result.seq)) return;
      const step = inflight;
      inflight = null;
      if (owner === null) {
        // The page names its release once; it counts at the generation the step was sent with.
        const key = `${result.owner.pluginId}@${result.owner.releaseId}`;
        const generation = step.generations.get(key) ?? null;
        // The page runs a release this environment does not serve: nothing it says lands.
        if (generation === null) return;
        owner = result.owner;
        started = { releaseId: key, generation };
      }
      if (
        result.owner.pluginId !== owner.pluginId ||
        result.owner.releaseId !== owner.releaseId ||
        !live()
      )
        return;
      if (!draftWritesApply(step.revision, input.storage.revision())) {
        // Decided on storage that has changed. The page's engine moved on in memory, so it opens
        // again on the storage as it is now before a step the user asked for runs again.
        const again: DraftsOp[] =
          step.op.kind === "open" || step.op.kind === "sync" || step.op.kind === "edited"
            ? [{ kind: "open" }]
            : [{ kind: "open" }, step.op];
        // A send's begin or end writes nothing, so it never needs the storage it was sent with.
        queue.unshift(...again);
        return pump();
      }
      for (const [key, value] of Object.entries(result.writes)) {
        if (value === null) input.storage.removeItem(key);
        else input.storage.setItem(key, value);
      }
      const now = input.readContents();
      for (const { key, content } of result.shown) {
        if (draftShowApplies(JSON.stringify(step.drafts[key]), JSON.stringify(now[key])))
          input.applyVersion(key, content ?? undefined);
      }
      offered = Object.fromEntries(
        Object.entries(result.offered).filter(
          (entry): entry is [string, NativeDraftVersion<Content>] => isVersion(entry[1]),
        ),
      );
      input.setOffered(offered);
      pump();
    },
  };
}

/**
 * The releases with a composer.drafts history an environment serves as admitted. The page picks
 * among them as web's registry does; none leaves the host's own history.
 */
export function draftHistoryReleases(
  config: Parameters<typeof featureContributionGeneration>[0],
  environmentId: string,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }> {
  const releases = new Map<string, { readonly pluginId: string; readonly releaseId: string }>();
  for (const entry of contributions)
    if (
      entry.surface === "composer.drafts" &&
      featureContributionGeneration(config, environmentId, entry) !== null
    )
      releases.set(`${entry.pluginId}@${entry.releaseId}`, {
        pluginId: entry.pluginId,
        releaseId: entry.releaseId,
      });
  return [...releases.values()];
}

/**
 * Which outbox messages began and ended since the last look, so the history hears of every send
 * the client's outbox holds. The outbox stays the only sender.
 */
export function outboxSendChanges(
  before: ReadonlyMap<string, string>,
  now: ReadonlyMap<string, string>,
): {
  readonly began: ReadonlyArray<readonly [id: string, environmentId: string]>;
  readonly ended: ReadonlyArray<readonly [id: string, environmentId: string]>;
} {
  return {
    began: [...now].filter(([id]) => !before.has(id)),
    ended: [...before].filter(([id]) => !now.has(id)),
  };
}

/** A rewind copy as a page's action names it: its command and thread, in the mount's environment. */
export interface RewindCopyRef {
  readonly commandId: string;
  readonly threadId: string;
}

/** Whether a copy belongs to the thread a question or action is about. */
const inRewindScope = (
  copy: { readonly environmentId: string; readonly threadId: string },
  thread: { readonly environmentId: string; readonly threadId: string },
) => copy.environmentId === thread.environmentId && copy.threadId === thread.threadId;

/**
 * The copy an action may act on: the one with the named command in the named thread of the asking
 * environment. A page naming another thread's or environment's copy gets none.
 */
export function ownRewindCopy<
  C extends {
    readonly commandId: string;
    readonly environmentId: string;
    readonly threadId: string;
  },
>(copies: ReadonlyArray<C>, environmentId: string, named: RewindCopyRef): C | undefined {
  return copies.find(
    (copy) =>
      copy.commandId === named.commandId &&
      inRewindScope(copy, { environmentId, threadId: named.threadId }),
  );
}
