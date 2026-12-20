import { createThreadPolicyApprovalCommands } from "@t3tools/client-runtime/rpc/thread-policy-approvals";

import { connectionAtomRuntime } from "../connection/runtime";

export const threadPolicyApprovals = createThreadPolicyApprovalCommands(connectionAtomRuntime);
