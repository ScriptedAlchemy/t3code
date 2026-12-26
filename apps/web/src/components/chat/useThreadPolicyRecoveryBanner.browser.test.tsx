import { RegistryContext } from "@effect/atom-react";
import { hasPendingPolicyApproval } from "@t3tools/client-runtime/thread-policy-approval";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPolicyApproval } from "@t3tools/contracts/threadPolicy";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "@rstest/core";

import { render } from "../../../test/render";
import { threadEnvironment } from "../../state/threads";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { useThreadPolicyRecoveryBanner } from "./useThreadPolicyRecoveryBanner";

const scope = {
  environmentId: EnvironmentId.make("environment"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread"),
};
const policy = {
  kind: { pluginId: "test/review", localId: "review", contractVersion: "1" },
  configVersion: 1,
  revision: 2,
};
const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const notice = (status: ThreadPolicyApproval["status"]): OrchestrationV2TurnItem => ({
  id: TurnItemId.make("notice"),
  threadId: scope.threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
  type: "system_notice",
  message: "Run the review.",
  policyApproval: {
    id: "approval",
    scope,
    sourceCommandId: CommandId.make("source"),
    binding: policy,
    digest: "digest",
    summary: "Run the review.",
    status,
    requestedAt: "2026-01-01T00:00:00Z",
    expiresAt: "2026-01-02T00:00:00Z",
  },
});

function Banner({ status }: { readonly status: ThreadPolicyApproval["status"] }) {
  const item = useThreadPolicyRecoveryBanner({
    ...scope,
    policy,
    approvalPending: hasPendingPolicyApproval([notice(status)]),
  });
  return item && <ComposerBannerStack items={[item]} />;
}

it("warns before a policy reset only while a message is waiting for approval", async () => {
  await using stack = new AsyncDisposableStack();
  const registry = stack.adopt(
    AtomRegistry.make({
      initialValues: [
        [
          threadEnvironment.policyStateAtom({ ...scope, revision: policy.revision }),
          AsyncResult.success({
            binding: { ...policy, config: {} },
            availability: { available: false, reason: "unavailable" },
            history: { entries: [], nextBeforeRevision: null },
          }),
        ],
      ],
    }),
    (registry) => registry.dispose(),
  );
  const show = (status: ThreadPolicyApproval["status"]) => (
    <RegistryContext.Provider value={registry}>
      <Banner status={status} />
    </RegistryContext.Provider>
  );
  await using screen = await render(show("pending"));
  const warning = screen.getByText("messages waiting for approval can no longer be approved", {
    exact: false,
  });
  await expect.element(warning).toBeVisible();
  await screen.rerender(show("declined"));
  await expect.element(screen.getByRole("button", { name: "Reset to chat policy" })).toBeVisible();
  await expect.element(warning).not.toBeAttached();
});
