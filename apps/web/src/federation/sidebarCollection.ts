import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import { BUILTIN_CHAT_POLICY_BINDING, type EnvironmentId } from "@t3tools/contracts";
import {
  orderSidebarCollection,
  selectSidebarCollection,
  type SidebarCollectionPolicy,
} from "@t3tools/plugin-api/ui";

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** Runs plugin collection policies over loaded threads before the host partitions and pages them. */
export function selectSidebarThreadCollection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly policies: ReadonlyArray<SidebarCollectionPolicy>;
  readonly protectedKeys: ReadonlyArray<string>;
  readonly hasUnloadedSettledThreads: boolean;
}) {
  const selected = selectSidebarCollection(
    {
      threads:
        input.policies.length === 0
          ? []
          : input.threads.map((thread) => {
              const config = input.serverConfigs.get(thread.environmentId);
              const kind =
                thread.source.policyKind ??
                (config?.environment.capabilities.threadShellPolicyKind
                  ? BUILTIN_CHAT_POLICY_BINDING.kind
                  : null);
              return {
                policy: kind && { pluginId: kind.pluginId, localId: kind.localId },
                key: keyOf(thread),
                environmentId: thread.environmentId,
                projectId: thread.projectId,
                threadId: thread.id,
                title: thread.title,
                parentThreadId: thread.lineage.parentThreadId,
              };
            }),
      protectedKeys: input.protectedKeys,
      hasUnloadedSettledThreads: input.hasUnloadedSettledThreads,
    },
    input.policies,
  );
  return {
    ...selected,
    threads:
      selected.hiddenKeys.size === 0
        ? input.threads
        : input.threads.filter((thread) => !selected.hiddenKeys.has(keyOf(thread))),
  };
}

interface SidebarSections {
  readonly pinnedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workingThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly snoozedThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly settledThreads: ReadonlyArray<EnvironmentThreadShell>;
}

export function orderSidebarThreadSections<Sections extends SidebarSections>(
  sections: Sections,
  orderedKeys: ReadonlyArray<string>,
): Sections {
  if (orderedKeys.length === 0) return sections;
  const order = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
    orderSidebarCollection(threads, orderedKeys, keyOf);
  return {
    ...sections,
    pinnedThreads: adjacentGroupMembers(order(sections.pinnedThreads)),
    activeThreads: adjacentGroupMembers(order(sections.activeThreads)),
    workingThreads: adjacentGroupMembers(order(sections.workingThreads)),
    snoozedThreads: adjacentGroupMembers(order(sections.snoozedThreads)),
    // The host groups settled members after taking its page, so groups do not exceed the limit.
    settledThreads: order(sections.settledThreads),
  };
}
