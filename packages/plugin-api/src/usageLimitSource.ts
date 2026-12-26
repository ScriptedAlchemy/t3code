import type {
  ProviderConsumeResetCreditResult,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import type * as Digest from "effect/crypto/Digest";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";

/** Usage limit source kinds a provider plugin can implement in place of the bundled reader. */
export type UsageLimitSourceKind = "cliproxy";

/** The host has already read the management key from wherever the setting keeps it. */
export interface UsageLimitSourceHub {
  readonly url: string;
  readonly managementKey: string;
}

export interface UsageLimitSourceReading {
  readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
  /** Hub provider names of enabled accounts the reader cannot read. */
  readonly unreadProviders: ReadonlyArray<string>;
}

/** Host conversions, so a hub reading shows the same bars as the provider's own probe. */
export interface UsageLimitSourceHost {
  readonly usageLimits: (input: {
    readonly checkedAt: string;
    readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
  }) => ServerProviderUsageLimits;
  /** A reading of one account that failed; `message` must already be public. */
  readonly unreadableUsageLimits: (input: {
    readonly checkedAt: string;
    readonly message: string;
  }) => ServerProviderUsageLimits;
  readonly codexPlanLabel: (planType: string | undefined) => string | undefined;
  readonly codexLimits: (input: {
    readonly checkedAt: string;
    readonly planType: string | undefined;
    readonly primary: CodexUsageWindow | null;
    readonly secondary: CodexUsageWindow | null;
  }) => ServerProviderUsageLimits;
  /** `rateLimits` is the `rate_limits` object of Claude Code's usage response. */
  readonly claudeLimits: (input: {
    readonly checkedAt: string;
    readonly rateLimits: object;
  }) => ServerProviderUsageLimits;
}

export interface CodexUsageWindow {
  readonly usedPercent: number;
  /** Epoch seconds. */
  readonly resetsAt: number | null;
  readonly windowDurationMins?: number;
}

/**
 * Errors carry only public details. The host still bounds each call with a deadline, validates
 * the result and removes the management key from any detail before clients see it.
 */
export interface UsageLimitSourceReader {
  readonly read: (
    hub: UsageLimitSourceHub,
  ) => Effect.Effect<UsageLimitSourceReading, UsageLimitSourceError>;
  readonly consumeResetCredit?: (
    hub: UsageLimitSourceHub,
    accountId: string,
    creditId: string,
  ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
}

export interface UsageLimitSourceImplementation {
  readonly kind: UsageLimitSourceKind;
  /** Built once per server start. The host's HTTP client refuses redirects. */
  readonly make: (
    host: UsageLimitSourceHost,
  ) => Effect.Effect<UsageLimitSourceReader, never, HttpClient.HttpClient | Digest.Digest>;
}
