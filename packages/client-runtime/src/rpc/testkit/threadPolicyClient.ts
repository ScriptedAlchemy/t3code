import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadPolicyApproval,
  type ServerConfig,
  type ThreadPolicyApprovalListInput,
  type ThreadPolicyApprovalRecoveryResult,
  type ThreadPolicyApprovalRespondRequest,
  type ThreadPolicyApprovalRespondResult,
  type ThreadPolicyOperationError,
  type ThreadPolicyReadInput,
  type ThreadPolicyRebindRequest,
  type ThreadPolicyRebindResult,
  type ThreadPolicyRecoveryResult,
  type ThreadPolicyState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../../connection/model.ts";
import * as EnvironmentSupervisor from "../../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../protocol.ts";
import type { RpcSession } from "../session.ts";

export const policyClientConfig: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make("environment-a"),
    label: "Environment A",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/logs",
    localTracingEnabled: false,
    otlpLogsEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  featurePlugins: [],
};

type PolicyClientHandler<Input, Output> =
  | ((input: Input) => Effect.Effect<Output, ThreadPolicyOperationError>)
  | undefined;

interface PolicyClientHandlers {
  readonly [ORCHESTRATION_V2_WS_METHODS.getScopedThreadPolicy]?: PolicyClientHandler<
    ThreadPolicyReadInput,
    ThreadPolicyState
  >;
  readonly [ORCHESTRATION_V2_WS_METHODS.rebindThreadPolicy]?: PolicyClientHandler<
    ThreadPolicyRebindRequest,
    ThreadPolicyRebindResult
  >;
  readonly [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicy]?: PolicyClientHandler<
    ThreadPolicyRebindRequest,
    ThreadPolicyRecoveryResult
  >;
  readonly [ORCHESTRATION_V2_WS_METHODS.listThreadPolicyApprovals]?: PolicyClientHandler<
    ThreadPolicyApprovalListInput,
    ReadonlyArray<ThreadPolicyApproval>
  >;
  readonly [ORCHESTRATION_V2_WS_METHODS.respondThreadPolicyApproval]?: PolicyClientHandler<
    ThreadPolicyApprovalRespondRequest,
    ThreadPolicyApprovalRespondResult
  >;
  readonly [ORCHESTRATION_V2_WS_METHODS.recoverThreadPolicyApproval]?: PolicyClientHandler<
    ThreadPolicyApprovalRespondRequest,
    ThreadPolicyApprovalRecoveryResult
  >;
}

export function policyClientSession(
  client: PolicyClientHandlers = {},
  initialConfig: Effect.Effect<ServerConfig> = Effect.succeed(policyClientConfig),
): RpcSession {
  return {
    // The host request helper uses validated unary replies, never the protocol's queue/discard modes.
    client: client as unknown as WsRpcProtocolClient,
    initialConfig,
    subscribeServerConfig: () => Stream.empty,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

export const makePolicyClientHarness = Effect.fn("PolicyClientTest.makeHarness")(function* (
  initial: RpcSession,
) {
  const activeSession = yield* SubscriptionRef.make(Option.some(initial));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: policyClientConfig.environment.environmentId,
      label: "A",
      httpBaseUrl: "https://a.example.test",
      wsBaseUrl: "wss://a.example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: activeSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    setDiscoveredRoutes: () => Effect.void,
  });
  return { activeSession, supervisor };
});

const decodeApproval = Schema.decodeSync(ThreadPolicyApproval);
export const pendingPolicyApproval = decodeApproval({
  id: "approval-review-1",
  scope: { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" },
  sourceCommandId: "source-review-command",
  digest: "review-digest-1",
  binding: {
    ...BUILTIN_CHAT_POLICY_BINDING,
    kind: { pluginId: "test/review-policy", localId: "review", contractVersion: "1" },
  },
  summary: "Run the proposed review.",
  requestedAt: "2026-12-01T10:00:00.000Z",
  expiresAt: "2026-12-01T11:00:00.000Z",
  status: "pending",
});

export const policyApprovalResponseRequest: ThreadPolicyApprovalRespondRequest = {
  scope: pendingPolicyApproval.scope,
  proposalId: pendingPolicyApproval.id,
  commandId: CommandId.make("approval-response-1"),
  digest: pendingPolicyApproval.digest,
  decision: "decline",
};
