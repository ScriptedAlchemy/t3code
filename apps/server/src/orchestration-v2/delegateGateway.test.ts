import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it } from "effect-rstest";
import { isUnmeteredCodexGateway } from "./delegateGateway.ts";

const gateway = {
  driver: ProviderDriverKind.make("codex"),
  auth: { status: "unknown", endpoint: "http://127.0.0.1:8317" },
  usageLimits: {
    checkedAt: "2026-12-18T02:00:26.492Z",
    windows: [],
    unavailable: { reason: "unsupported" },
  },
} as const;

it("distinguishes a local router from an identified account or failed usage probe", () => {
  expect(isUnmeteredCodexGateway(gateway)).toBe(true);
  expect(isUnmeteredCodexGateway({ ...gateway, auth: { status: "authenticated" } })).toBe(false);
  expect(isUnmeteredCodexGateway({ ...gateway, auth: { status: "unknown" } })).toBe(false);
  expect(
    isUnmeteredCodexGateway({ ...gateway, driver: ProviderDriverKind.make("claudeAgent") }),
  ).toBe(false);
  expect(
    isUnmeteredCodexGateway({
      ...gateway,
      usageLimits: { ...gateway.usageLimits, unavailable: { reason: "probeFailed" } },
    }),
  ).toBe(false);
});
