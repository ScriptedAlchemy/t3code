import type { ServerProvider } from "@t3tools/contracts/server";

// A local Codex router can rotate credentials between requests. A reset on
// one upstream response is not a reset for the router's entire launch queue.
export function isUnmeteredCodexGateway(
  provider: Pick<ServerProvider, "driver" | "auth" | "usageLimits"> | undefined,
) {
  return (
    provider?.driver === "codex" &&
    provider.auth.status === "unknown" &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(
      provider.auth.endpoint ?? "",
    ) &&
    provider.usageLimits?.unavailable?.reason === "unsupported" &&
    provider.usageLimits.windows.length === 0 &&
    !provider.usageLimits.zeroSpendCap
  );
}
