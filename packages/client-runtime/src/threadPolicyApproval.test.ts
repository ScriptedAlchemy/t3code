import { describe, expect, it } from "vite-plus/test";

import {
  pendingPolicyApproval as approval,
  policyApprovalResponseRequest as request,
} from "./rpc/testkit/threadPolicyClient.ts";
import { threadPolicyApprovalDisplay } from "./threadPolicyApproval.ts";

describe("host approval presentation", () => {
  it("keeps inherited and unauthorized notices readable without response actions", () => {
    const authorized = threadPolicyApprovalDisplay({
      approval,
      state: null,
      local: true,
      permitted: true,
    });
    expect(authorized.canRespond).toBe(true);
    expect(authorized.canRecover).toBe(false);
    expect(authorized.canRetry).toBe(false);
    for (const [local, permitted] of [
      [false, true],
      [true, false],
    ] as const) {
      const display = threadPolicyApprovalDisplay({ approval, state: null, local, permitted });
      expect(display.approval.summary).toBe(approval.summary);
      expect(display.canRespond).toBe(false);
      expect(display.canRecover).toBe(false);
      expect(display.message).not.toBeNull();
    }
  });

  it("offers only recovery while an exact response is uncertain", () => {
    const display = threadPolicyApprovalDisplay({
      approval,
      state: { phase: "uncertain", request },
      local: true,
      permitted: true,
    });
    expect(display.canRespond).toBe(false);
    expect(display.canRecover).toBe(true);
    expect(display.canRetry).toBe(false);
    expect(display.approval.status).toBe("pending");
  });

  it("offers an explicit retry of the retained response only after a successful missing recovery", () => {
    const state = { phase: "missing" as const, request };
    const display = threadPolicyApprovalDisplay({ approval, state, local: true, permitted: true });
    expect(display.canRespond).toBe(false);
    expect(display.canRecover).toBe(true);
    expect(display.canRetry).toBe(true);
    const ambiguous = threadPolicyApprovalDisplay({
      approval,
      state: { phase: "uncertain", request, code: "unavailable" },
      local: true,
      permitted: true,
    });
    expect(ambiguous.canRetry).toBe(false);
  });

  it("uses the terminal core notice after another device resolves or Stop cancels a request", () => {
    for (const status of ["approved", "declined", "expired", "cancelled", "stale"] as const) {
      const display = threadPolicyApprovalDisplay({
        approval: { ...approval, status },
        state: { phase: "uncertain", request },
        local: true,
        permitted: true,
      });
      expect(display.approval.status).toBe(status);
      expect(display.pending).toBe(false);
      expect(display.canRespond).toBe(false);
      expect(display.canRecover).toBe(false);
    }
  });

  it("shows a confirmed receipt while the subscription catches up and preserves a newer notice", () => {
    const state = {
      phase: "resolved" as const,
      request,
      result: {
        commandId: request.commandId,
        sequence: 7,
        approval: { ...approval, status: "declined" as const },
      },
    };
    expect(
      threadPolicyApprovalDisplay({ approval, state, local: true, permitted: true }).approval
        .status,
    ).toBe("declined");
    expect(
      threadPolicyApprovalDisplay({
        approval: { ...approval, status: "cancelled" },
        state,
        local: true,
        permitted: true,
      }).approval.status,
    ).toBe("cancelled");
  });
});
