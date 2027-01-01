import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
import {
  selectSidebarCollection,
  type SidebarCollectionPolicy,
} from "@t3tools/plugin-api/ui-collections";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type { PluginRuntimeClient } from "./client.ts";
import {
  SIDEBAR_COLLECTION_MAX_THREADS,
  SIDEBAR_COLLECTION_MAX_TITLE,
  type SidebarCollectionMount,
  type SidebarCollectionRuntimeInput,
  type SidebarCollectionRuntimeResult,
} from "./protocol.ts";

type CollectionThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "projectId" | "title" | "source" | "lineage"
>;

/** The row key a policy names, the same key the web sidebar gives it. */
const sidebarCollectionKey = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

export type SidebarCollectionThreads = Omit<SidebarCollectionRuntimeInput, "channel" | "revision">;

/**
 * One environment's loaded threads as one list shows them to its policies. A page belongs to one
 * server, so it sees only that server's threads. Rows past the message bound are unloaded as far
 * as it can tell. Policy kinds are as the server reported them; see `withHostPolicyKinds`.
 */
export function sidebarCollectionThreads(input: {
  readonly environmentId: string;
  readonly threads: ReadonlyArray<CollectionThread>;
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
}): SidebarCollectionThreads {
  const own = input.threads.filter((thread) => thread.environmentId === input.environmentId);
  const listed = own.slice(0, SIDEBAR_COLLECTION_MAX_THREADS);
  const threads = listed.map((thread) => {
    const kind = thread.source.policyKind;
    return {
      key: sidebarCollectionKey(thread),
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      threadId: thread.id,
      title: thread.title.slice(0, SIDEBAR_COLLECTION_MAX_TITLE),
      parentThreadId: thread.lineage.parentThreadId,
      policy: kind ? { pluginId: kind.pluginId, localId: kind.localId } : null,
    };
  });
  const keys = new Set(threads.map(({ key }) => key));
  return {
    threads,
    protectedKeys: [...new Set(input.protectedKeys)].filter((key) => keys.has(key)).slice(0, 16),
    hasUnloadedSettledThreads: input.hasUnloadedSettledThreads || own.length > listed.length,
  };
}

/**
 * Fills the built-in chat policy kind in for a server that leaves chat threads without one, as the
 * web sidebar does. The page's host knows the server; the lists that share the page do not.
 */
export function withHostPolicyKinds(
  threads: SidebarCollectionThreads,
  fillsPolicyKind: boolean,
): SidebarCollectionThreads {
  if (!fillsPolicyKind) return threads;
  const { pluginId, localId } = BUILTIN_CHAT_POLICY_BINDING.kind;
  return {
    ...threads,
    threads: threads.threads.map((thread) =>
      thread.policy === null ? { ...thread, policy: { pluginId, localId } } : thread,
    ),
  };
}

export interface SidebarCollectionArrangement {
  readonly hiddenKeys: ReadonlySet<string>;
  readonly orderedKeys: ReadonlyArray<string>;
  /** Whether an admitted policy orders rows, even if it ordered none of these. */
  readonly ordersRows: boolean;
  /** Whether an admitted policy filters rows, even if it hid none of these. */
  readonly filtersVisibility: boolean;
}

/**
 * One list's revisions on one page. The host sends each changed set of threads as a new revision
 * and applies only the answer to the latest one on this channel, trimmed to rows that revision had
 * and never hiding a protected row. A late answer, or one for another list, is dropped.
 */
export function createSidebarCollectionSession(channel: string) {
  let sent: string | null = null;
  let current: {
    readonly input: SidebarCollectionRuntimeInput;
    readonly keys: ReadonlySet<string>;
    readonly protectedKeys: ReadonlySet<string>;
  } | null = null;
  return {
    /** The revision to send for these threads: the current one when they did not change. */
    next(threads: SidebarCollectionThreads): SidebarCollectionRuntimeInput {
      const json = JSON.stringify(threads);
      if (current !== null && json === sent) return current.input;
      sent = json;
      current = {
        input: {
          channel,
          revision: current === null ? 0 : current.input.revision + 1,
          ...threads,
        },
        keys: new Set(threads.threads.map(({ key }) => key)),
        protectedKeys: new Set(threads.protectedKeys),
      };
      return current.input;
    },
    accept(result: SidebarCollectionRuntimeResult): SidebarCollectionArrangement | null {
      const latest = current;
      if (
        latest === null ||
        result.channel !== channel ||
        result.revision !== latest.input.revision
      )
        return null;
      return {
        hiddenKeys: new Set(
          result.hiddenKeys.filter((key) => latest.keys.has(key) && !latest.protectedKeys.has(key)),
        ),
        orderedKeys: [...new Set(result.orderedKeys)].filter((key) => latest.keys.has(key)),
        ordersRows: result.ordersRows,
        filtersVisibility: result.filtersVisibility,
      };
    },
  };
}

/** The arrangement a list applies: its environments' answers combined. */
export interface MergedSidebarCollection extends SidebarCollectionArrangement {
  /**
   * Whether an environment whose policies filter rows has unloaded settled history. Its policies
   * never saw those rows, so no settled count that includes them is exact.
   */
  readonly uncertainSettledCount: boolean;
}

/**
 * Combines environments' answers in environment order. Each environment's page sees only its own
 * rows, so filters combine and every environment orders its own rows; `orderSidebarCollection`
 * with the environment as scope keeps one environment's order from moving another's rows.
 */
export function mergeSidebarCollections(
  environments: ReadonlyArray<{
    readonly arrangement: SidebarCollectionArrangement | null;
    readonly hasUnloadedSettledThreads: boolean;
  }>,
): MergedSidebarCollection | null {
  const answered = environments.filter(
    (
      environment,
    ): environment is {
      readonly arrangement: SidebarCollectionArrangement;
      readonly hasUnloadedSettledThreads: boolean;
    } => environment.arrangement !== null,
  );
  if (answered.length === 0) return null;
  return {
    hiddenKeys: new Set(answered.flatMap(({ arrangement }) => [...arrangement.hiddenKeys])),
    orderedKeys: answered.flatMap(({ arrangement }) =>
      arrangement.ordersRows ? arrangement.orderedKeys : [],
    ),
    ordersRows: answered.some(({ arrangement }) => arrangement.ordersRows),
    filtersVisibility: answered.some(({ arrangement }) => arrangement.filtersVisibility),
    uncertainSettledCount: answered.some(
      ({ arrangement, hasUnloadedSettledThreads }) =>
        arrangement.filtersVisibility && hasUnloadedSettledThreads,
    ),
  };
}

/**
 * The runtime page's answer: the host's admitted policies over one revision, run by the same
 * selector the web sidebar uses. A policy from a release the host did not admit never runs.
 */
export function answerSidebarCollection(
  input: SidebarCollectionRuntimeInput,
  policies: ReadonlyArray<SidebarCollectionPolicy>,
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
): SidebarCollectionRuntimeResult {
  const allowed = new Set(admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`));
  const admittedPolicies = policies.filter(
    ({ pluginId, releaseId }) =>
      pluginId !== undefined && releaseId !== undefined && allowed.has(`${pluginId}@${releaseId}`),
  );
  const { channel, revision, ...threads } = input;
  const result = selectSidebarCollection(threads, admittedPolicies);
  return {
    channel,
    revision,
    filtersVisibility: result.filtersVisibility,
    ordersRows: admittedPolicies.some(({ fields }) => fields.includes("order")),
    hiddenKeys: [...result.hiddenKeys],
    orderedKeys: [...result.orderedKeys],
    failedPolicies: result.failedPolicies.slice(0, 64),
  };
}

/**
 * The runtime page's end: answers the mount's threads, or the newest ones of each list the host
 * already sent, and every revision after. Reads the policies per answer. Returns a function that
 * stops it.
 */
export function serveSidebarCollection(
  bridge: Pick<PluginRuntimeClient, "post" | "onCollection">,
  mount: SidebarCollectionMount,
  policies: () => ReadonlyArray<SidebarCollectionPolicy>,
): () => void {
  let answered = false;
  const answer = (input: SidebarCollectionRuntimeInput) => {
    answered = true;
    bridge.post({
      _tag: "collection",
      result: answerSidebarCollection(input, policies(), mount.admitted),
    });
  };
  const stop = bridge.onCollection(answer);
  if (!answered) answer(mount.input);
  return stop;
}

/**
 * A shared page's sessions, one per list. A list that leaves loses its session, so an answer for it
 * arriving later is dropped even if a list with the same id joins again.
 */
export function createSidebarCollectionSessions() {
  const sessions = new Map<string, ReturnType<typeof createSidebarCollectionSession>>();
  return {
    /** The inputs to send for these lists, in their order. */
    inputs(
      channels: ReadonlyMap<string, SidebarCollectionChannel>,
      fillsPolicyKind: boolean,
    ): ReadonlyArray<SidebarCollectionRuntimeInput> {
      for (const listId of sessions.keys()) if (!channels.has(listId)) sessions.delete(listId);
      return [...channels].map(([listId, channel]) => {
        let session = sessions.get(listId);
        if (session === undefined) {
          session = createSidebarCollectionSession(listId);
          sessions.set(listId, session);
        }
        return session.next(withHostPolicyKinds(JSON.parse(channel.threadsJson), fillsPolicyKind));
      });
    },
    accept(result: SidebarCollectionRuntimeResult): SidebarCollectionArrangement | null {
      return sessions.get(result.channel)?.accept(result) ?? null;
    },
  };
}

export interface SidebarCollectionChannel {
  /** The list's `SidebarCollectionThreads` as JSON, so an unchanged list is cheap to compare. */
  readonly threadsJson: string;
  readonly onArrangement: (arrangement: SidebarCollectionArrangement | null) => void;
}

/**
 * The lists that share each environment's page, as when the home list and the sidebar both show in
 * an expanded layout. The first list on an environment renders its page; when it leaves, the next
 * one does. Each list keeps its own channel, so one list's scope never reaches another's answer.
 */
export function createSidebarCollectionPages() {
  const environments = new Map<string, Map<string, SidebarCollectionChannel>>();
  const snapshots = new Map<string, ReadonlyMap<string, SidebarCollectionChannel>>();
  const listeners = new Set<() => void>();
  const changed = (environmentId: string) => {
    snapshots.delete(environmentId);
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Adds or updates a list's channel. A list keeps its place, so the page does not move. */
    set(environmentId: string, listId: string, channel: SidebarCollectionChannel) {
      let channels = environments.get(environmentId);
      if (channels === undefined) environments.set(environmentId, (channels = new Map()));
      const previous = channels.get(listId);
      channels.set(listId, channel);
      if (previous?.threadsJson !== channel.threadsJson) changed(environmentId);
    },
    remove(environmentId: string, listId: string) {
      const channels = environments.get(environmentId);
      if (!channels?.delete(listId)) return;
      if (channels.size === 0) environments.delete(environmentId);
      changed(environmentId);
    },
    /** The environments whose page this list renders, in a stable order. */
    ownedBy(listId: string): ReadonlyArray<string> {
      return [...environments]
        .filter(([, channels]) => channels.keys().next().value === listId)
        .map(([environmentId]) => environmentId)
        .sort();
    },
    /** The lists' current channels, for delivering answers. */
    channels(environmentId: string): ReadonlyMap<string, SidebarCollectionChannel> {
      return environments.get(environmentId) ?? new Map();
    },
    /**
     * The lists and their threads, as one value that changes only when a list joins, leaves or
     * changes its threads, for a page to subscribe to. Read answers' recipients from `channels`.
     */
    snapshot(environmentId: string): ReadonlyMap<string, SidebarCollectionChannel> {
      let snapshot = snapshots.get(environmentId);
      if (snapshot === undefined) {
        snapshot = new Map(environments.get(environmentId));
        snapshots.set(environmentId, snapshot);
      }
      return snapshot;
    },
  };
}

export type SidebarCollectionPages = ReturnType<typeof createSidebarCollectionPages>;
