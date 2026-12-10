import effectPackageJson from "effect/package.json" with { type: "json" };

const grokEffectVersion = effectPackageJson.version;

export const grokClientShareKeys = [
  "@t3tools/contracts",
  "effect/Effect",
  "effect/Schema",
] as const;

export const grokNodeShareKeys = [
  ...grokClientShareKeys,
  "@effect/platform-node/NodeServices",
  "@t3tools/provider-core/server/IdAllocator",
  "@t3tools/provider-core/server/McpProviderSessions",
  "@t3tools/provider-core/server/ProviderAdapter",
  "@t3tools/provider-core/server/ProviderContinuationRequests",
  "@t3tools/provider-core/server/ProviderEventLoggers",
  "@t3tools/provider-core/server/ProviderHost",
  "@t3tools/provider-core/server/ProviderLatestVersions",
  "@t3tools/provider-core/server/managedProvider",
  "@t3tools/shared/AgentScope",
  "@t3tools/shared/HostProcess",
  "@t3tools/shared/shell",
  "@t3tools/provider-cursor/server/CursorAgentSdk",
  "@t3tools/provider-cursor/server/CursorSdk",
  "@t3tools/provider-cursor/server/CursorUsageAccounts",
  "@t3tools/provider-cursor/server/sdk",
  "effect/Array",
  "effect/Cache",
  "effect/Cause",
  "effect/Channel",
  "effect/Clock",
  "effect/Config",
  "effect/Context",
  "effect/DateTime",
  "effect/Deferred",
  "effect/Duration",
  "effect/Equal",
  "effect/Exit",
  "effect/Fiber",
  "effect/FileSystem",
  "effect/Layer",
  "effect/Option",
  "effect/Path",
  "effect/PlatformError",
  "effect/Predicate",
  "effect/Queue",
  "effect/Random",
  "effect/Ref",
  "effect/References",
  "effect/Result",
  "effect/SchemaAST",
  "effect/SchemaGetter",
  "effect/SchemaIssue",
  "effect/SchemaTransformation",
  "effect/Scope",
  "effect/Semaphore",
  "effect/Stream",
  "effect/SubscriptionRef",
  "effect/Tracer",
  "effect/crypto/SecureRandom",
  "effect/http/HttpClient",
  "effect/http/HttpClientRequest",
  "effect/http/HttpClientResponse",
  "effect/observability",
  "effect/process/ChildProcess",
  "effect/process/ChildProcessSpawner",
] as const;

export const grokShareConfig = (key: string) => ({
  singleton: true,
  strictVersion: true,
  // Workspace bindings are coordinated with the host build.
  requiredVersion:
    key.startsWith("effect/") || key.startsWith("@effect/") ? grokEffectVersion : (false as const),
});

export const makeGrokHostShares = (modules: Readonly<Record<string, object>>) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = grokShareConfig(key);
      return [
        key,
        {
          // Federation still needs a semver value when workspace version matching is disabled.
          version: shareConfig.requiredVersion || "0.0.0",
          lib: () => module,
          shareConfig,
        },
      ] as const;
    }),
  );
