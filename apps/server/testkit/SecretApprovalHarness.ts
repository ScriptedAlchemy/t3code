import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthClientSession } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { AuthenticatedSession } from "../src/auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

export const layerGrantor = (
  principal: AuthenticatedSession,
  options: {
    readonly isActive?: () => boolean;
    readonly invalidated?: Effect.Effect<void>;
  } = {},
) => {
  const client: AuthClientSession = {
    ...principal,
    client: { deviceType: "unknown" },
    issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
    expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
    lastConnectedAt: null,
    connected: false,
    current: false,
  };
  return Layer.effect(
    SessionStore.SessionStore,
    Effect.map(SessionStore.SessionStore, (real) => ({
      ...real,
      listActive: () => Effect.sync(() => (options.isActive?.() === false ? [] : [client])),
      awaitInvalidation: () => options.invalidated ?? Effect.never,
    })),
  ).pipe(
    Layer.provide(SessionStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-test-grantor-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

const layerIdleRuntime = ProviderReplayHarness.layerWithRegistry(
  { name: "secret-approval" },
  ProviderAdapterRegistry.layerFromAdapters([]),
  { runEffectWorker: false },
);

/** The live session whose agent presents `credential` for the thread, as the real manager records it. */
export const layerAgentSession = (session: {
  readonly providerSessionId: string;
  readonly threadId: ThreadId;
  readonly credential: string;
}) =>
  Layer.effect(
    ProviderSessionManager.ProviderSessionManagerV2,
    Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (real) => ({
      ...real,
      mcpCredentialFor: ({ providerSessionId, threadId }) =>
        Effect.succeed(
          providerSessionId === session.providerSessionId && threadId === session.threadId
            ? session.credential
            : undefined,
        ),
    })),
  ).pipe(Layer.provide(layerIdleRuntime));

export const layerWithThreadState = (
  overrides: Pick<
    ThreadManagement.ThreadManagementService["Service"],
    "getThreadRecords" | "getThreadEventSequence" | "streamStoredEventsFrom"
  > &
    Partial<Pick<ThreadManagement.ThreadManagementService["Service"], "dispatch">>,
) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (real) => ({ ...real, ...overrides })),
  ).pipe(Layer.provide(layerIdleRuntime));
