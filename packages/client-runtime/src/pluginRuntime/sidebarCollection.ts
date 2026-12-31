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
export const sidebarCollectionKey = (
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

export type SidebarCollectionThreads = Omit<SidebarCollectionRuntimeInput, "revision">;

/**
 * One environment's loaded threads as its policies see them. A page belongs to one server, so it
 * sees only that server's threads. Rows past the message bound are unloaded as far as it can tell.
 */
export function sidebarCollectionThreads(input: {
  readonly environmentId: string;
  readonly threads: ReadonlyArray<CollectionThread>;
  /** Whether this server leaves a chat thread without a policy kind, for the host to fill in. */
  readonly fillsPolicyKind: boolean;
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
}): SidebarCollectionThreads {
  const own = input.threads.filter((thread) => thread.environmentId === input.environmentId);
  const listed = own.slice(0, SIDEBAR_COLLECTION_MAX_THREADS);
  const threads = listed.map((thread) => {
    const kind =
      thread.source.policyKind ?? (input.fillsPolicyKind ? BUILTIN_CHAT_POLICY_BINDING.kind : null);
    return {
      key: sidebarCollectionKey(thread),
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      threadId: thread.id,
      title: thread.title.slice(0, SIDEBAR_COLLECTION_MAX_TITLE),
      parentThreadId: thread.lineage.parentThreadId,
      policy: kind && { pluginId: kind.pluginId, localId: kind.localId },
    };
  });
  const keys = new Set(threads.map(({ key }) => key));
  return {
    threads,
    protectedKeys: [...new Set(input.protectedKeys)].filter((key) => keys.has(key)).slice(0, 16),
    hasUnloadedSettledThreads: input.hasUnloadedSettledThreads || own.length > listed.length,
  };
}

export interface SidebarCollectionArrangement {
  readonly hiddenKeys: ReadonlySet<string>;
  readonly orderedKeys: ReadonlyArray<string>;
  /** Whether an admitted policy orders rows, even if it ordered none of these. */
  readonly ordersRows: boolean;
}

/**
 * One page's revisions. The host sends each changed set of threads as a new revision and applies
 * only the answer to the latest one, trimmed to rows that revision had and never hiding a
 * protected row. A late answer, or one for another page, is dropped.
 */
export function createSidebarCollectionSession() {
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
        input: { revision: current === null ? 0 : current.input.revision + 1, ...threads },
        keys: new Set(threads.threads.map(({ key }) => key)),
        protectedKeys: new Set(threads.protectedKeys),
      };
      return current.input;
    },
    accept(result: SidebarCollectionRuntimeResult): SidebarCollectionArrangement | null {
      const latest = current;
      if (latest === null || result.revision !== latest.input.revision) return null;
      return {
        hiddenKeys: new Set(
          result.hiddenKeys.filter((key) => latest.keys.has(key) && !latest.protectedKeys.has(key)),
        ),
        orderedKeys: [...new Set(result.orderedKeys)].filter((key) => latest.keys.has(key)),
        ordersRows: result.ordersRows,
      };
    },
  };
}

/**
 * Combines environments' answers in environment order. Filters combine. As on the web, where only
 * the first ordering policy orders rows, only the first environment with one orders them.
 */
export function mergeSidebarCollections(
  arrangements: ReadonlyArray<SidebarCollectionArrangement | null>,
): SidebarCollectionArrangement | null {
  const answered = arrangements.filter((arrangement) => arrangement !== null);
  if (answered.length === 0) return null;
  const owner = answered.find((arrangement) => arrangement.ordersRows);
  return {
    hiddenKeys: new Set(answered.flatMap((arrangement) => [...arrangement.hiddenKeys])),
    orderedKeys: owner?.orderedKeys ?? [],
    ordersRows: owner !== undefined,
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
  const { revision, ...threads } = input;
  const result = selectSidebarCollection(threads, admittedPolicies);
  return {
    revision,
    filtersVisibility: result.filtersVisibility,
    ordersRows: admittedPolicies.some(({ fields }) => fields.includes("order")),
    hiddenKeys: [...result.hiddenKeys],
    orderedKeys: [...result.orderedKeys],
    failedPolicies: result.failedPolicies.slice(0, 64),
  };
}

/**
 * The runtime page's end: answers the mount's threads, or the newest ones the host already sent,
 * and every revision after. Reads the policies per answer. Returns a function that stops it.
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
