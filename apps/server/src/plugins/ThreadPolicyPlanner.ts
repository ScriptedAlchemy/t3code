import {
  CommandId,
  type OrchestrationV2Subagent,
  type RunId,
  type ThreadId,
  type ThreadPolicyBinding,
  type ThreadPolicyWorkOwner,
} from "@t3tools/contracts";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";

import { stableId } from "./DomainPlanner.ts";

export interface PreparedRelatedWork {
  readonly intent: Extract<FeatureHostIntent, { readonly type: "related-work.create" }>;
  readonly commandId: CommandId;
  readonly owner: ThreadPolicyWorkOwner;
}

export function prepareRelatedWork(input: {
  readonly binding: ThreadPolicyBinding;
  readonly domainId: string;
  readonly threadId: ThreadId;
  readonly parentRunId: RunId;
  readonly intents: ReadonlyArray<FeatureHostIntent>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "threadId" | "runId" | "origin" | "policyOwnership">
  >;
}): ReadonlyArray<PreparedRelatedWork> {
  const keys = new Set<string>();
  const prepared: PreparedRelatedWork[] = [];
  for (const intent of input.intents) {
    if (intent.type !== "related-work.create") continue;
    if (keys.has(intent.key)) throw new Error("A policy plan repeats a related-work key.");
    keys.add(intent.key);
    const owner: ThreadPolicyWorkOwner = {
      pluginId: input.binding.kind.pluginId,
      domainId: input.domainId,
      kindLocalId: input.binding.kind.localId,
      kindContractVersion: input.binding.kind.contractVersion,
      bindingRevision: input.binding.revision,
      key: intent.key,
    };
    if (
      input.subagents.some((task) => {
        const current = task.policyOwnership;
        return (
          task.threadId === input.threadId &&
          task.runId === input.parentRunId &&
          task.origin === "app_owned" &&
          current !== undefined &&
          current.pluginId === owner.pluginId &&
          current.domainId === owner.domainId &&
          current.kindLocalId === owner.kindLocalId &&
          current.kindContractVersion === owner.kindContractVersion &&
          current.bindingRevision === owner.bindingRevision &&
          current.key === owner.key
        );
      })
    ) {
      throw new Error("A policy already owns this related-work key for the parent run.");
    }
    prepared.push({
      intent,
      owner,
      commandId: CommandId.make(
        stableId(
          "thread-policy-work",
          input.threadId,
          input.parentRunId,
          owner.pluginId,
          owner.domainId,
          owner.kindLocalId,
          owner.kindContractVersion,
          String(owner.bindingRevision),
          owner.key,
        ),
      ),
    });
  }
  return prepared;
}
