// An in-process environment for app render scenarios: a fetch stub for its HTTP API and a
// session that answers the shell, thread and config subscriptions from fixtures. Other RPCs
// stay pending so nothing retries on timers. Everything above the wire is the app's own.
import {
  AuthStandardClientScopes,
  authScopeResponse,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { VcsStatusStreamEvent } from "@t3tools/contracts/git";
import { threadIssueKeysEqual } from "@t3tools/contracts/issue";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  OrchestrationV2DispatchCommandError,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { ServerConfig } from "@t3tools/contracts/server";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts/terminal";
import type {
  ConnectionAttemptError,
  ConnectionCatalogEntry,
  ConnectionTransientError,
  EnvironmentConnectionLease,
  RouteCheck,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { APP_VERSION } from "~/branding";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcSchema from "effect/rpc/RpcSchema";

export const ENVIRONMENT_ID = EnvironmentId.make("environment-render");
export const PROJECT_ID = ProjectId.make("project-render");
const CODEX = ProviderInstanceId.make("codex");
const MODEL = { instanceId: CODEX, model: "gpt-5.4" };
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
// After the last visit, so the wake is unseen.
const WOKE_AT = DateTime.makeUnsafe("2026-03-17T20:12:28.000Z");

const descriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "Render scenarios",
  platform: { os: "linux", arch: "x64" },
  // A matching version, since a mismatch adds an update banner a typical user never sees.
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    repositoryIdentity: true,
    sideChats: true,
    freshContext: true,
    worktreeLaunchWithoutBaseRef: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
    threadStop: true,
  },
};
const auth = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
};

const readyProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
) => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-03-17T19:12:28.000Z",
  models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
});
export const CODEX_PROVIDER = readyProvider(CODEX, "codex", [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
]);
export const CLAUDE_PROVIDER = {
  ...readyProvider("claudeAgent", "claudeAgent", [
    { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
  ]),
  slashCommands: [{ name: "compact" }],
};

const decodeServerConfig = Schema.decodeUnknownSync(ServerConfig);
export const makeServerConfig = (
  providers: ReadonlyArray<unknown>,
  supportsIssues = false,
  settings: Record<string, unknown> = {},
  scratchWorkspaceRoot?: string,
  peerLinks = false,
): ServerConfig => ({
  ...decodeServerConfig({
    environment: {
      ...descriptor,
      capabilities: { ...descriptor.capabilities, issues: supportsIssues, peerLinks },
    },
    auth,
    cwd: "/workspace/render",
    ...(scratchWorkspaceRoot !== undefined ? { scratchWorkspaceRoot } : {}),
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings,
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
});
let baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
// A server only leaves threads out of the shell when it serves their families.
const serverConfig = (): ServerConfig =>
  threads.some((thread) => thread.olderSettled)
    ? { ...baseServerConfig, shellThreadFamilies: true }
    : baseServerConfig;

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "render",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};

const base = (threadId: ThreadId, runId: RunId, id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: AT,
  completedAt: AT,
  updatedAt: AT,
});

function userItem(threadId: ThreadId, runId: RunId, id: string, ordinal: number, text: string) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "user_message",
    messageId: MessageId.make(id),
    text,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  } satisfies OrchestrationV2TurnItem;
}

function assistantItem(
  threadId: ThreadId,
  runId: RunId,
  id: string,
  ordinal: number,
  text: string,
  streaming = false,
) {
  return {
    ...base(threadId, runId, id, ordinal),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
    ...(streaming ? { status: "running" as const, completedAt: null } : {}),
  } satisfies OrchestrationV2TurnItem;
}

function run(
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  userMessageId: string,
  modelSelection: ModelSelection = MODEL,
) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(userMessageId),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    completedAt: AT,
    checkpointId: null,
    contextHandoffId: null,
  } satisfies OrchestrationV2Run;
}

export interface FakeThread {
  readonly shell?: Partial<OrchestrationV2ThreadShell>;
  /** Makes this a side chat of that thread. */
  readonly projectId?: ProjectId;
  readonly sideChatOf?: ThreadId;
  /** Makes this a subagent the provider started under that thread, which takes no messages. */
  readonly providerSubagentOf?: ThreadId;
  /** Makes this an older settled thread the shell leaves out; only its family read returns it. */
  readonly olderSettled?: true;
  /** Makes this a thread whose snooze has ended, which the sidebar marks Woke until it is visited. */
  readonly woke?: true;
  /** Makes this a thread deleted on the server: the shell leaves it out and its detail says so. */
  readonly deleted?: true;
  /** Makes this an archived thread: the shell leaves it out and its detail says so. */
  readonly archived?: true;
  readonly id: ThreadId;
  readonly title: string;
  /** Defaults to the project's own checkout. */
  readonly worktreePath?: string;
  /** Defaults to GPT-5.4 on Codex. */
  readonly modelSelection?: ModelSelection;
  /** The first is the thread's active provider thread. */
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly issues?: OrchestrationV2ThreadShell["issues"];
  readonly pullRequests?: OrchestrationV2ThreadShell["pullRequests"];
  readonly pendingBackgroundTasks?: OrchestrationV2ThreadShell["pendingBackgroundTasks"];
  /** Makes this a thread a linked environment's agent started, delegated from that thread. */
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"];
  readonly delegatedFrom?: OrchestrationV2ThreadShell["delegatedFrom"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly plans?: OrchestrationV2ThreadProjection["plans"];
  /** An item of another thread shows as inherited, as in a fork of that thread. */
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages?: OrchestrationV2ThreadProjection["messages"];
  readonly runtimeRequests?: OrchestrationV2ThreadProjection["runtimeRequests"];
  readonly subagents?: OrchestrationV2ThreadProjection["subagents"];
}

/** A thread of `turns` user prompts, each answered in markdown with a list and inline code. */
export function threadWithHistory(
  name: string,
  turns: number,
  modelSelection: ModelSelection = MODEL,
): FakeThread {
  const id = ThreadId.make(name);
  const runs: OrchestrationV2Run[] = [];
  const items: OrchestrationV2TurnItem[] = [];
  for (let turn = 0; turn < turns; turn++) {
    const runId = RunId.make(`${name}-run-${turn}`);
    runs.push(run(id, runId, turn + 1, `${name}-user-${turn}`, modelSelection));
    items.push(
      userItem(id, runId, `${name}-user-${turn}`, turn * 2, `${name}: question ${turn}`),
      assistantItem(
        id,
        runId,
        `${name}-assistant-${turn}`,
        turn * 2 + 1,
        `Answer ${turn} for ${name}.\n\n- checked \`Sidebar.tsx\`\n- ran the tests\n\n` +
          "The width is now `clamp(next, MIN_WIDTH, MAX_WIDTH)`, so the layout no longer jumps.",
      ),
    );
  }
  return { id, title: `Thread ${name}`, modelSelection, runs, items };
}

/** `thread` with one more pending request at its end. */
export function withRequest(
  thread: FakeThread,
  kind: "command" | "user_input" = "command",
  question = "What happens next?",
): FakeThread {
  const id = `${thread.id}-request-${thread.runtimeRequests?.length ?? 0}`;
  const source = thread.items.at(-1)!;
  const request = {
    id: RuntimeRequestId.make(id),
    kind,
    nodeId: NodeId.make(`${id}-node`),
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: source.updatedAt,
    resolvedAt: null,
  } satisfies OrchestrationV2RuntimeRequest;
  const item = {
    threadId: thread.id,
    runId: source.runId,
    nodeId: request.nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    title: null,
    startedAt: source.updatedAt,
    completedAt: null,
    updatedAt: source.updatedAt,
    id: TurnItemId.make(`${id}-item`),
    status: "waiting" as const,
    ordinal: source.ordinal + 1,
    requestId: request.id,
  };
  return {
    ...thread,
    runtimeRequests: [...(thread.runtimeRequests ?? []), request],
    items: [
      ...thread.items,
      kind === "user_input"
        ? {
            ...item,
            type: "user_input_request",
            questions: [
              {
                id: "next",
                header: "Next",
                question,
                options: [{ label: "Fixture option", description: "Synthetic choice" }],
              },
            ],
          }
        : { ...item, type: "approval_request", requestKind: kind, prompt: `Approve ${thread.id}` },
    ],
  };
}

export function threadWithPolicyApproval(
  name: string,
  status: "pending" | "cancelled",
): FakeThread {
  const thread = threadWithHistory(name, 1);
  const parent = thread.runs[0]!;
  const summary = "Approve this request.";
  return {
    ...thread,
    runs: [{ ...parent, status: "cancelled" }],
    items: [
      ...thread.items,
      {
        ...base(thread.id, parent.id, "review-notice", thread.items.length),
        type: "system_notice",
        runId: null,
        title: "Approval requested",
        message: summary,
        level: "info",
        policyApproval: {
          id: "review-approval",
          scope: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, threadId: thread.id },
          sourceCommandId: CommandId.make("review-request"),
          digest: "review-digest",
          binding: {
            kind: {
              pluginId: "example/thread-child-work",
              localId: "review",
              contractVersion: "1",
            },
            configVersion: 1,
            revision: 1,
          },
          summary,
          requestedAt: DateTime.formatIso(AT),
          expiresAt: "2026-03-18T19:12:28.000Z",
          status,
          ...(status === "cancelled" ? { resolvedAt: DateTime.formatIso(AT) } : {}),
        },
      },
    ],
  };
}

const parentOf = (thread: FakeThread) => thread.sideChatOf ?? thread.providerSubagentOf;

function shellOf(thread: FakeThread): OrchestrationV2ThreadShell {
  const latest = thread.runs.at(-1);
  const modelSelection = thread.modelSelection ?? MODEL;
  return {
    id: thread.id,
    projectId: thread.projectId ?? PROJECT_ID,
    title: thread.title,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: thread.worktreePath ?? null,
    activeProviderThreadId: thread.providerThreads?.[0]?.id ?? null,
    ...(thread.issues === undefined ? {} : { issues: thread.issues }),
    ...(thread.pullRequests === undefined ? {} : { pullRequests: thread.pullRequests }),
    ...(thread.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: thread.pendingBackgroundTasks }),
    ...(thread.linkOrigin === undefined ? {} : { linkOrigin: thread.linkOrigin }),
    ...(thread.delegatedFrom === undefined ? {} : { delegatedFrom: thread.delegatedFrom }),
    lineage: {
      rootThreadId: parentOf(thread) ?? thread.id,
      parentThreadId: parentOf(thread) ?? null,
      relationshipToParent: thread.providerSubagentOf ? "subagent" : null,
      ...(thread.sideChatOf ? { sideChat: true } : {}),
    },
    forkedFrom: null,
    createdBy: thread.providerSubagentOf ? "agent" : "user",
    creationSource: thread.providerSubagentOf ? "provider" : "web",
    latestRunId: latest?.id ?? null,
    activeRunId: null,
    // Idle reads as waiting on the user, which shows a per-second duration in the sidebar.
    status: latest ? "completed" : "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    // A side chat without a run has no message yet, so a start may reuse it.
    latestUserMessageAt: thread.sideChatOf && latest === undefined ? null : AT,
    hasActionableProposedPlan: false,
    itemCount: thread.items.length,
    visibleItemCount: thread.items.length,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: thread.olderSettled ? "settled" : null,
    settledAt: thread.olderSettled ? AT : null,
    lastVisitedAt: AT,
    deletedAt: null,
    ...(thread.woke ? { snoozedAt: AT, snoozedUntil: WOKE_AT } : {}),
    ...thread.shell,
  };
}

function projectionOf(thread: FakeThread): OrchestrationV2ThreadProjection {
  const shell = shellOf(thread);
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = thread.items.map(
    (item, position) => ({
      position,
      visibility: item.threadId === thread.id ? "local" : "inherited",
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    }),
  );
  return {
    thread: {
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      branch: shell.branch,
      worktreePath: shell.worktreePath,
      activeProviderThreadId: shell.activeProviderThreadId,
      lineage: shell.lineage,
      forkedFrom: null,
      ...(shell.linkOrigin === undefined ? {} : { linkOrigin: shell.linkOrigin }),
      ...(shell.delegatedFrom === undefined ? {} : { delegatedFrom: shell.delegatedFrom }),
      createdBy: shell.createdBy,
      creationSource: shell.creationSource,
      createdAt: AT,
      updatedAt: AT,
      archivedAt: thread.archived ? AT : null,
      settledOverride: shell.settledOverride,
      settledAt: shell.settledAt,
      lastVisitedAt: AT,
      deletedAt: thread.deleted ? AT : null,
    },
    runs: [...thread.runs],
    attempts: [],
    nodes: [],
    subagents: [...(thread.subagents ?? [])],
    providerSessions: [],
    providerThreads: [...(thread.providerThreads ?? [])],
    providerTurns: [],
    runtimeRequests: [...(thread.runtimeRequests ?? [])],
    messages: thread.messages ?? [],
    plans: thread.plans ?? [],
    turnItems: [...thread.items],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: AT,
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Keyed by thread id: a live thread subscription's queue, for pushing events to it.
const threadSubscribers = new Map<string, Queue.Queue<OrchestrationV2ThreadStreamItem>>();
let terminalMetadataSubscriber: Queue.Queue<TerminalMetadataStreamEvent> | null = null;
let shellSubscriber: Queue.Queue<OrchestrationV2ShellStreamItem> | null = null;
let threads: ReadonlyArray<FakeThread> = [];
let dispatched: OrchestrationV2Command[] = [];
let acceptCommands = false;
let projects: ReadonlyArray<OrchestrationProjectShell> = [project];
let holdCommand: (command: OrchestrationV2Command) => boolean = () => false;
let pendingDispatches: Array<{
  readonly command: OrchestrationV2Command;
  readonly reply: Deferred.Deferred<
    never,
    OrchestrationV2DispatchCommandError | Cause.TimeoutError
  >;
}> = [];
let sequence = 1;
const configSnapshot = () => ({
  version: 1 as const,
  type: "snapshot" as const,
  config: serverConfig(),
});
const shellSnapshot = (): OrchestrationV2ShellStreamItem => ({
  kind: "snapshot",
  snapshot: {
    schemaVersion: 1,
    snapshotSequence: sequence,
    projects,
    threads: threads
      .filter((thread) => !thread.olderSettled && !thread.deleted && !thread.archived)
      .map(shellOf),
    archivedThreads: [],
  },
});
const publishConfigSnapshot = () => {
  for (const subscriber of configSubscribers) {
    Effect.runSync(Queue.offer(subscriber, configSnapshot()));
  }
};
export function publishFeaturePlugins(featurePlugins: NonNullable<ServerConfig["featurePlugins"]>) {
  baseServerConfig = { ...baseServerConfig, featurePlugins };
  publishConfigSnapshot();
}
export function publishServerConfig(patch: Partial<ServerConfig>) {
  baseServerConfig = { ...baseServerConfig, ...patch };
  publishConfigSnapshot();
}
const publishSnapshots = () => {
  publishConfigSnapshot();
  if (shellSubscriber !== null) {
    sequence += 1;
    Effect.runSync(Queue.offerAll(shellSubscriber, [shellSnapshot(), { kind: "synchronized" }]));
  }
};
export function publishFakeThreads(fixtures: ReadonlyArray<FakeThread>) {
  threads = fixtures;
  publishSnapshots();
  for (const thread of threads) {
    const subscriber = threadSubscribers.get(thread.id);
    if (subscriber === undefined) continue;
    Effect.runSync(
      Queue.offerAll(subscriber, [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        { kind: "synchronized" },
      ]),
    );
  }
}
/** Another client removes a project. */
export function removeFakeProject(id: ProjectId) {
  projects = projects.filter((candidate) => candidate.id !== id);
  publishSnapshots();
}
let heldCatchUp: ThreadId | null = null;
/** Sends a thread's missed updates without the marker that ends them, until `finish`. */
export function holdCatchUp(threadId: ThreadId) {
  heldCatchUp = threadId;
  const finish = () => {
    if (heldCatchUp !== threadId) return;
    heldCatchUp = null;
    const subscriber = threadSubscribers.get(threadId);
    if (subscriber) Effect.runSync(Queue.offer(subscriber, { kind: "synchronized" }));
  };
  return { finish, [Symbol.dispose]: finish };
}

/** Replaces one thread and sends it to the subscription that has it open. */
export function publishFakeThread(thread: FakeThread) {
  threads = threads.map((candidate) => (candidate.id === thread.id ? thread : candidate));
  sequence += 1;
  const subscriber = threadSubscribers.get(thread.id);
  if (!subscriber) throw new Error(`${thread.id} is not open.`);
  Effect.runSync(
    Queue.offerAll(subscriber, [
      { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
      { kind: "synchronized" },
    ]),
  );
}
const configSubscribers = new Set<Queue.Queue<ReturnType<typeof configSnapshot>>>();
const subscribeConfig = () =>
  subscribe([configSnapshot()], (queue) => {
    configSubscribers.add(queue);
    return () => {
      configSubscribers.delete(queue);
    };
  });
let vcsStatusSubscriber: Queue.Queue<VcsStatusStreamEvent> | null = null;

const subscribe = <A>(first: ReadonlyArray<A>, register?: (queue: Queue.Queue<A>) => () => void) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<A>();
      yield* Queue.offerAll(queue, first);
      if (register) {
        const unregister = register(queue);
        yield* Effect.addFinalizer(() => Effect.sync(unregister));
      }
      return Stream.fromQueue(queue);
    }),
  );

type RpcHandler = (input: never, environmentId: EnvironmentId) => unknown;
const handlers: Record<string, RpcHandler> = {
  // Recorded, and accepted only when the scenario asks, since a pending command holds every
  // later command on its thread.
  [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
    Effect.suspend(() => {
      dispatched.push(command);
      if (acceptCommands && !holdCommand(command)) {
        if (command.type === "thread.issue.unlink" && shellSubscriber !== null) {
          const thread = threads.find((candidate) => candidate.id === command.threadId);
          if (thread === undefined) throw new Error("Unknown thread for issue unlink");
          const updated = {
            ...thread,
            issues: thread.issues?.filter((issue) => !threadIssueKeysEqual(issue, command)) ?? [],
          };
          threads = threads.map((candidate) => (candidate === thread ? updated : candidate));
          sequence += 1;
          return Queue.offer(shellSubscriber, {
            kind: "thread.updated",
            sequence,
            location: "active",
            thread: shellOf(updated),
          }).pipe(Effect.as({ sequence }));
        }
        if (command.type !== "thread.fork" || shellSubscriber === null)
          return Effect.succeed({ sequence: sequence + 1 });
        // A resent fork finds the side chat it already made.
        const existing = threads.find((thread) => thread.id === command.targetThreadId);
        const fork: FakeThread = existing ?? {
          id: command.targetThreadId,
          title: command.title ?? (command.sideChat ? "Side chat" : "Fork"),
          ...(command.sideChat ? { sideChatOf: command.sourceThreadId } : {}),
          runs: [],
          items: [],
        };
        if (existing === undefined) threads = [...threads, fork];
        sequence += 1;
        return Queue.offer(shellSubscriber, {
          kind: "thread.updated",
          sequence,
          location: "active",
          thread: shellOf(fork),
        }).pipe(Effect.as({ sequence }));
      }
      const reply = Deferred.makeUnsafe<
        never,
        OrchestrationV2DispatchCommandError | Cause.TimeoutError
      >();
      pendingDispatches.push({ command, reply });
      return Deferred.await(reply);
    }),
  [WS_METHODS.subscribeTerminalMetadata]: (_input, environmentId) =>
    subscribe<TerminalMetadataStreamEvent>([{ type: "snapshot", terminals: [] }], (queue) => {
      if (environmentId !== ENVIRONMENT_ID) return () => {};
      terminalMetadataSubscriber = queue;
      return () => {
        if (terminalMetadataSubscriber === queue) terminalMetadataSubscriber = null;
      };
    }),
  [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (_input, environmentId) =>
    subscribe<OrchestrationV2ShellStreamItem>(
      [shellSnapshot(), { kind: "synchronized" }],
      (queue) => {
        if (environmentId !== ENVIRONMENT_ID) return () => {};
        shellSubscriber = queue;
        return () => {
          if (shellSubscriber === queue) shellSubscriber = null;
        };
      },
    ),
  [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input: { readonly threadId: ThreadId }) => {
    const thread = threads.find((candidate) => candidate.id === input.threadId);
    if (!thread) return Stream.never;
    return subscribe<OrchestrationV2ThreadStreamItem>(
      [
        { kind: "snapshot", snapshotSequence: sequence, projection: projectionOf(thread) },
        ...(heldCatchUp === thread.id ? [] : [{ kind: "synchronized" as const }]),
      ],
      (queue) => {
        threadSubscribers.set(thread.id, queue);

        // A replaced subscription closes after its successor registers.
        return () => {
          if (threadSubscribers.get(thread.id) === queue) threadSubscribers.delete(thread.id);
        };
      },
    );
  },
  [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { readonly threadId: ThreadId }) => {
    const rootOf = (thread: FakeThread) => parentOf(thread) ?? thread.id;
    const requested = threads.find((candidate) => candidate.id === input.threadId);
    return Effect.succeed({
      snapshotSequence: sequence,
      threads: requested
        ? threads.filter((thread) => rootOf(thread) === rootOf(requested)).map(shellOf)
        : [],
    });
  },
  [WS_METHODS.subscribeVcsStatus]: () =>
    subscribe<VcsStatusStreamEvent>([], (queue) => {
      vcsStatusSubscriber = queue;
      return () => {
        if (vcsStatusSubscriber === queue) vcsStatusSubscriber = null;
      };
    }),
  [WS_METHODS.subscribeServerConfig]: subscribeConfig,
};

// Unanswered calls stay pending, like a server that has not replied yet.
const clientOf = (environmentId: EnvironmentId) =>
  new Proxy(handlers, {
    get: (target, method: string) => (input: never) => {
      const handler = target[method];
      if (handler) return handler(input, environmentId);
      const rpc = WsRpcGroup.requests.get(method);
      return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
    },
  }) as unknown as WsRpcProtocolClient;

const session: Omit<EnvironmentConnectionLease["session"], "client"> = {
  initialConfig: Effect.sync(serverConfig),
  subscribeServerConfig: subscribeConfig,
  ready: Effect.void,
  probe: Effect.void,
  socketOpened: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
};

export type OpenSession = (
  session: EnvironmentConnectionLease["session"],
) => Effect.Effect<EnvironmentConnectionLease["session"]>;
const openDefaultSession: OpenSession = Effect.succeed;
let openSession = openDefaultSession;
let environmentDisposed = Promise.withResolvers<void>();
let dropCurrentSession: (error: ConnectionTransientError) => void = () => {};

/**
 * Stands in for client-runtime's ConnectionDriver: every connection opens the session above, so
 * a second registered machine starts with the same project and threads. Live updates reach only
 * the first machine.
 */
export const fakeDriver = {
  connect: (
    entry: ConnectionCatalogEntry,
  ): Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope> =>
    Effect.gen(function* () {
      // Each connection's session can be lost on its own, as with a real socket.
      const lost = Deferred.makeUnsafe<never, ConnectionTransientError>();
      const plain = {
        ...session,
        client: clientOf(entry.target.environmentId),
        closed: Deferred.await(lost),
      };
      // An attempt that a test keeps waiting must not outlive the test and hold up the next one.
      const opened = yield* Effect.raceFirst(
        openSession(plain),
        Effect.promise(() => environmentDisposed.promise).pipe(Effect.as(plain)),
      );
      dropCurrentSession = (error) => Deferred.doneUnsafe(lost, Effect.fail(error));
      // Like the real driver, a connection is not up until its session is ready.
      yield* opened.ready;
      return {
        prepared: {
          environmentId: entry.target.environmentId,
          label: entry.target.label,
          httpBaseUrl: window.location.origin,
          socketUrl: window.location.origin.replace(/^http/, "ws"),
          httpAuthorization: null,
          target: entry.target,
        },
        session: opened,
        refusedRouteIds: [],
      };
    }),
  preflight: () => Effect.succeed("ready" as const),
  checkHost: () => Effect.succeed<RouteCheck>("unchecked"),
  mintLanCredential: () => Effect.die("Fake environments report no LAN routes."),
};
export type FakeDriver = typeof fakeDriver;

const realFetch = globalThis.fetch;
// The app polls for its environment from import, before a test installs one. Hold that
// first discovery until then, so it neither asks the dev server nor waits for the next poll.
let releaseFirstDiscovery = () => {};
const firstInstall = new Promise<void>((resolve) => (releaseFirstDiscovery = resolve));
globalThis.fetch = (input, init) =>
  new URL(input instanceof Request ? input.url : String(input), window.location.href).pathname ===
  "/.well-known/t3/environment"
    ? firstInstall.then(() => globalThis.fetch(input, init))
    : realFetch(input, init);
const encodedDescriptor = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor)(descriptor),
);

/** Serves the environment's HTTP API and these threads until disposed. */
export function installFakeEnvironment(
  fixtures: ReadonlyArray<FakeThread>,
  options?: {
    readonly acceptCommands?: boolean;
    readonly permissions?: ReadonlyArray<AuthEnvironmentScope>;
    readonly cloudSpeechKeys?: CloudSpeechKeys;
    readonly keybindings?: ResolvedKeybindingsConfig;
    readonly extraProjects?: ReadonlyArray<
      Pick<OrchestrationProjectShell, "id" | "title"> &
        Partial<Pick<OrchestrationProjectShell, "repositoryIdentity">>
    >;
    /** Commands left unanswered even when accepting, until `rejectPendingCommand`. */
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    /** Runs as each connection opens its session, e.g. to hold a reconnect. */
    readonly openSession?: OpenSession;
    readonly providers?: ReadonlyArray<unknown>;
    readonly featurePlugins?: ServerConfig["featurePlugins"];
    readonly distributionThreadPolicyDefault?: ServerConfig["distributionThreadPolicyDefault"];
    readonly distributionThreadPolicyDefaultAvailable?: boolean;
    readonly voiceTranscription?: boolean;
    /** Lets a draft start several models, each in its own worktree. */
    readonly requiredWorktreeBootstrap?: boolean;
    readonly settings?: Record<string, unknown>;
    readonly scratchWorkspaceRoot?: string;
    /** Lets threads move to linked machines. */
    readonly peerLinks?: boolean;
    /** Groups the project with its copy on another machine. */
    readonly repositoryIdentity?: OrchestrationProjectShell["repositoryIdentity"];
  },
): Disposable {
  threads = fixtures;
  baseServerConfig = {
    ...makeServerConfig(
      options?.providers ?? [CODEX_PROVIDER],
      fixtures.some((thread) => (thread.issues?.length ?? 0) > 0),
      options?.settings,
      options?.scratchWorkspaceRoot,
      options?.peerLinks,
    ),
    keybindings: options?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    ...(options?.featurePlugins === undefined ? {} : { featurePlugins: options.featurePlugins }),
    ...(options?.distributionThreadPolicyDefault && {
      distributionThreadPolicyDefault: options.distributionThreadPolicyDefault,
    }),
    ...(options?.distributionThreadPolicyDefaultAvailable !== undefined && {
      distributionThreadPolicyDefaultAvailable: options.distributionThreadPolicyDefaultAvailable,
    }),
  };
  dispatched = [];
  if (options?.voiceTranscription || options?.requiredWorktreeBootstrap) {
    const { environment } = baseServerConfig;
    baseServerConfig = {
      ...baseServerConfig,
      environment: {
        ...environment,
        capabilities: {
          ...environment.capabilities,
          ...(options.voiceTranscription ? { voiceTranscription: true } : {}),
          ...(options.requiredWorktreeBootstrap ? { requiredWorktreeBootstrap: true } : {}),
        },
      },
    };
  }
  acceptCommands = options?.acceptCommands === true;
  projects = [
    { ...project, repositoryIdentity: options?.repositoryIdentity ?? null },
    ...(options?.extraProjects ?? []).map((extra) => ({
      ...project,
      ...extra,
      workspaceRoot: `/workspace/${extra.title}`,
    })),
  ];
  publishSnapshots();
  holdCommand = options?.holdCommand ?? (() => false);
  openSession = options?.openSession ?? openDefaultSession;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return realFetch(input, init);
    if (url.pathname === "/.well-known/t3/environment") return json(encodedDescriptor);
    if (url.pathname === "/api/auth/session") {
      return json({
        authenticated: true,
        auth,
        ...(options?.permissions === undefined
          ? { scopes: AuthStandardClientScopes }
          : authScopeResponse(options.permissions)),
        sessionMethod: "browser-session-cookie",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    if (url.pathname === "/api/voice/cloud/keys" && options?.cloudSpeechKeys) {
      return json(options.cloudSpeechKeys);
    }
    // Snapshot endpoints fall back to the socket, which serves the same fixtures.
    if (/^\/(api|oauth|\.well-known)\//.test(url.pathname)) return json({}, 404);
    return realFetch(input, init);
  };
  releaseFirstDiscovery();
  return {
    [Symbol.dispose]: () => {
      globalThis.fetch = realFetch;
      threads = [];
      baseServerConfig = makeServerConfig([CODEX_PROVIDER]);
      dispatched = [];
      acceptCommands = false;
      projects = [project];
      holdCommand = () => false;
      openSession = openDefaultSession;
      environmentDisposed.resolve();
      environmentDisposed = Promise.withResolvers<void>();
      pendingDispatches = [];
      publishSnapshots();
    },
  };
}

/** Ends the oldest held command as the client does when the server confirms nothing for a minute. */
export async function abandonPendingCommand(): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(pending.reply, new Cause.TimeoutError("No confirmation within 60 seconds.")),
  );
}

/** Answers the oldest unanswered command with the server's rejection. */
/** Delivers a live event to the open thread's subscription, as the server streams one. */
export function pushThreadEvent(event: OrchestrationV2DomainEvent): void {
  const subscriber = threadSubscribers.get(event.threadId);
  if (subscriber === undefined) throw new Error(`No subscription to thread ${event.threadId}`);
  sequence += 1;
  Effect.runSync(Queue.offer(subscriber, { kind: "event", sequence, event }));
}

export async function rejectPendingCommand(message: string, cause?: Error): Promise<void> {
  const pending = pendingDispatches.shift();
  if (!pending) throw new Error("No pending command");
  await Effect.runPromise(
    Deferred.fail(
      pending.reply,
      new OrchestrationV2DispatchCommandError({
        commandId: pending.command.commandId,
        commandType: pending.command.type,
        message,
        ...(cause && { cause }),
      }),
    ),
  );
}

/** Commands the app dispatched to the environment, oldest first. */
export function dispatchedCommands(): ReadonlyArray<OrchestrationV2Command> {
  return dispatched;
}

/** Drops the open connection's session; the app reconnects through `openSession`. */
export function dropConnection(error: ConnectionTransientError): void {
  dropCurrentSession(error);
}

/** Answers one RPC method with `handler` until disposed. */
export function answerRpc(method: string, handler: RpcHandler): Disposable {
  const previous = handlers[method];
  handlers[method] = handler;
  return {
    [Symbol.dispose]: () => {
      if (previous) handlers[method] = previous;
      else delete handlers[method];
    },
  };
}
