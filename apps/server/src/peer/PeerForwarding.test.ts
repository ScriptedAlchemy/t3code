import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  managedPolicyDeniedMessage,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OrchestratorMcpThreadListItem } from "@t3tools/contracts/orchestratorMcp";
import { Project } from "@t3tools/contracts/project";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { expect, it } from "effect-rstest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Schema from "effect/Schema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeUserSteer, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as Calls from "../../testkit/story/Calls.ts";
import * as StubAdapter from "../../testkit/story/StubAdapter.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AgentRequests from "../mcp/AgentRequests.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  idleThreadProjection,
  launchedMessage,
  liveThreadShell,
} from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");
const boxScheduledTaskId = ScheduledTaskId.make("scheduled-task:box-seed");
const endlessRun = RunId.make("run:box-endless");
const steeredThread = ThreadId.make("thread:laptop-steered");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([
      StubAdapter.make({
        key: ProviderInstanceId.make("codex"),
        config: { driver: ProviderDriverKind.make("codex") },
        calls: Calls.make(Quiescence.makeController().tracker),
        turns: new Map(),
      }),
    ]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      const launchedShell = (threadId: ThreadId) =>
        Ref.get(seen).pipe(
          Effect.map((current) => {
            const input = current.launches.find((candidate) => candidate.threadId === threadId);
            return input === undefined
              ? null
              : {
                  ...liveThreadShell(threadId, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection ?? {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                };
          }),
        );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell !== null
                  ? attachLinkOrigin(shell)
                  : launchedShell(threadId).pipe(
                      Effect.flatMap((launched) =>
                        launched === null ? Effect.succeed(null) : attachLinkOrigin(launched),
                      ),
                    ),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          launchedShell(input.threadId).pipe(
            Effect.flatMap((launched) =>
              launched === null
                ? real
                    .getProjectThreadRecords(input, kinds, options)
                    .pipe(
                      Effect.flatMap((records) =>
                        attachLinkOrigin(records.thread).pipe(
                          Effect.map((thread) => ({ ...records, thread })),
                        ),
                      ),
                    )
                : attachLinkOrigin(launched).pipe(Effect.map(idleThreadProjection)),
            ),
          ),
        getThreadRecords: (threadId, kinds, options) =>
          launchedShell(threadId).pipe(
            Effect.flatMap((launched) =>
              launched === null
                ? real
                    .getThreadRecords(threadId, kinds, options)
                    .pipe(
                      Effect.flatMap((records) =>
                        attachLinkOrigin(records.thread).pipe(
                          Effect.map((thread) => ({ ...records, thread })),
                        ),
                      ),
                    )
                : attachLinkOrigin(launched).pipe(Effect.map(idleThreadProjection)),
            ),
          ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        readShellSnapshot: () =>
          real
            .readShellSnapshot()
            .pipe(
              Effect.map(
                Effect.flatMap((snapshot) =>
                  Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                    Effect.map((threads) => ({ ...snapshot, threads })),
                  ),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            // A run that never ends, named by the tests that need one.
            Effect.andThen(
              input.runId === endlessRun && input.timeoutMs > 1 ? Effect.never : Effect.void,
            ),
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, input.runId === endlessRun ? "running" : "completed"),
              timedOut: input.runId === endlessRun,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>, failAfterWrite = false) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        checkWorktreeBase: (input) =>
          input.workspaceStrategy.type === "worktree" &&
          input.workspaceStrategy.baseRef === "no-such-branch"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId: input.projectId,
                  projectTitle: "t3code",
                  workspaceRoot: "/box/t3code",
                  baseRef: "no-such-branch",
                }),
              )
            : Effect.void,
        launch: (input) =>
          failAfterWrite
            ? real.launch(input).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
                      projectId: input.projectId,
                      instanceId: input.modelSelection.instanceId,
                    }),
                  ),
                ),
              )
            : Ref.update(seen, (current) => ({
                ...current,
                launches: [...current.launches, input],
              })).pipe(
                Effect.as({
                  threadId: input.threadId!,
                  projection: {
                    ...idleThreadProjection({
                      ...liveThreadShell(input.threadId!, {
                        runtimeMode: input.runtimeMode,
                        interactionMode: input.interactionMode,
                      }),
                      projectId: input.projectId,
                      title: input.title,
                      modelSelection: input.modelSelection ?? {
                        instanceId: ProviderInstanceId.make("codex"),
                        model: "gpt-5.4",
                      },
                    }),
                    messages:
                      input.initialMessage === undefined
                        ? []
                        : [launchedMessage(input.threadId!, boxRun, input.initialMessage)],
                    ...(input.initialMessage?.messageId === undefined
                      ? {}
                      : {
                          runs: [
                            {
                              ...makeRun(input.threadId!, "running"),
                              id: boxRun,
                              userMessageId: input.initialMessage.messageId,
                            },
                          ],
                        }),
                  },
                  resumed: false,
                }),
              ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  options?: { readonly failLaunchAfterWrite?: boolean; readonly policy?: ManagedPolicySummary },
) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer.pipe(Layer.provide(PeerLinks.layerSsh))),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provideMerge(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerSeedSchedule = Layer.effectDiscard(
      Effect.gen(function* () {
        const schedules = yield* ScheduledTaskService.ScheduledTaskService;
        yield* schedules.upsert({
          id: boxScheduledTaskId,
          title: "Box seed",
          prompt: "Seed",
          projectId: boxProject,
          schedule: { type: "interval", everyMs: 60_000 },
          enabled: true,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "auto",
          interactionMode: "default",
        });
      }),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
      layerSeedSchedule,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(AgentRequests.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen, options?.failLaunchAfterWrite === true)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools, Layer.empty, options?.policy);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:a\nb"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:a"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(steeredThread, { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
          ...(shell.id === steeredThread
            ? [
                turnItemUpdatedEvent(
                  "laptop-steer",
                  makeUserSteer(shell.id, runId, DateTime.makeUnsafe(0)),
                ),
              ]
            : []),
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = (options?: {
  readonly wrapThreads?: (
    real: ThreadManagement.ThreadManagementService["Service"],
  ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
}) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const core = yield* Layer.build(layerLaptopCore);
    const threads = Context.get(core, ThreadManagement.ThreadManagementService);
    const wrappedCore =
      options?.wrapThreads === undefined
        ? core
        : Context.add(
            core,
            ThreadManagement.ThreadManagementService,
            ThreadManagement.ThreadManagementService.of({
              ...threads,
              ...options.wrapThreads(threads),
            }),
          );
    const layerHere = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(AgentRequests.layer),
      Layer.provide(seedLaptopThreads),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provideMerge(Layer.succeedContext(wrappedCore)),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    const scopeOf = (
      caller: string,
      capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
      providerSessionId = `provider-session:${caller}`,
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: laptop.environmentId,
      requestNamespace: providerSessionId,
      thread: {
        threadId: ThreadId.make(caller),
        providerSessionId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities,
      issuedAt: 1,
    });
    const call = (
      caller: string,
      name: string,
      args: Record<string, unknown>,
      capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
      providerSessionId?: string,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeOf(caller, capabilities, providerSessionId),
          ),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const callAsClient = (
      name: string,
      args: Record<string, unknown>,
      access: AuthMcpClientAccess = "read-only",
    ) =>
      server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scopeOf("outside-client"),
          requestNamespace: "client:session-1",
          thread: undefined,
          client: { sessionId: "session-1", label: "claude.ai", access },
        }),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
      sql: Context.get(linking, SqlClient.SqlClient),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      call,
      callAsClient,
    };
  });

const setupLinked = (
  access: AuthMcpClientAccess = "auto",
  options?: {
    readonly failLaunchAfterWrite?: boolean;
    readonly policy?: ManagedPolicySummary;
    readonly wrapThreads?: (
      real: ThreadManagement.ThreadManagementService["Service"],
    ) => Partial<ThreadManagement.ThreadManagementService["Service"]>;
  },
) =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession, options);
    const a = yield* makeLaptop(options);
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("the links list says the machine it runs on is left out, not unlinked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [{ environmentId: box.environmentId }],
        notListed: expect.stringMatching(/\b(this|current|own) (machine|environment)\b/i),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [
          {
            threadId: boxThread,
            runtimeMode: "auto",
            link: `t3-thread://v2/${box.environmentId}/${boxThread}`,
            settledAt: null,
            snoozedUntil: null,
          },
        ],
      });
      const projects = yield* a.call("thread:laptop-full", "t3_project_list", {
        environmentId: box.environmentId,
      });
      expect(projects.structuredContent).toEqual({
        projects: [{ id: boxProject, title: "t3code", workspaceRoot: "/box/t3code" }],
        nextCursor: null,
      });
      expect(JSON.stringify(threads.structuredContent)).not.toMatch(
        /"(latestRunId|settled|snoozed|pinned)"/,
      );

      // An older version there or here refuses a row without every field, so the link carries them.
      const overLink = <S extends Schema.Decoder<unknown>>(tool: string, success: S) =>
        a.peers.call({
          environmentId: box.environmentId,
          tool,
          arguments: tool === "t3_thread_list" ? { projectId: boxProject } : {},
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success,
        });
      const full = yield* overLink(
        "t3_thread_list",
        Schema.Struct({ threads: Schema.Array(OrchestratorMcpThreadListItem) }),
      );
      expect(full.threads).toMatchObject([{ threadId: boxThread, snoozed: false, pinned: false }]);
      yield* overLink("t3_project_list", Schema.Struct({ projects: Schema.Array(Project) }));

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        fromOriginatingLink: true,
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
        receiverLabel: "Box",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      const replay = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(replay.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const linksOff = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: { linkedEnvironments: false },
} satisfies ManagedPolicySummary;

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, linksOff),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(linksOff.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a policy turning links off refuses what an existing link sends here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("full-access", { policy: linksOff });
      const target = { environmentId: box.environmentId, threadId: boxThread };
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        ...target,
        message: "Carry on there.",
      });
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", target);

      expect.soft([sent.isError, read.isError]).toEqual([true, true]);
      expect(yield* Ref.get(seen)).toEqual(nothingSeen);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      // The box cannot see that the user steered the caller here, so the wait there is cut short.
      const steered = yield* a.call("thread:laptop-steered", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        runId: endlessRun,
        timeoutMs: 45_000,
      });
      expect(steered.structuredContent).toMatchObject({ status: "running", timedOut: true });
      expect((yield* Ref.get(seen)).waits.at(-1)?.timeoutMs).toBe(1);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      const retry = yield* send("thread:laptop-full", "same-key");
      expect(retry.structuredContent).toMatchObject({
        replay: expect.stringContaining("Nothing new"),
      });
      yield* send("thread:laptop-other", "same-key");
      const [first, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The origin intercepts retries before contacting even an older peer.
      expect((yield* Ref.get(seen)).sends).toHaveLength(2);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an offline peer leaves the key free and a write requires a durable reservation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("auto");
      const send = a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "When ready",
        clientRequestId: "offline",
      });
      yield* Ref.set(b.asleep, true);
      const offline = yield* send.pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust("3 seconds");
      expect(failureOf(yield* Fiber.join(offline)).message).toContain("did not run");
      yield* Ref.set(b.asleep, false);
      const sql = a.sql;
      yield* sql`CREATE TEMP TRIGGER block_reservation BEFORE INSERT ON mcp_agent_requests
      WHEN json_extract(NEW.outcome,'$.pending')=1 BEGIN SELECT RAISE(ABORT,'offline'); END`;
      expect((yield* send).isError).toBe(true);
      expect((yield* Ref.get(seen)).sends).toHaveLength(0);
      yield* sql`DROP TRIGGER block_reservation`;
      const replies = yield* Effect.all([send, send], { concurrency: 2 });
      for (const result of replies)
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a definite peer refusal leaves the key free for a corrected send", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");
      const send = (threadId: string) =>
        a.call("thread:laptop-full", "t3_thread_send", {
          environmentId: box.environmentId,
          threadId,
          message: "Retry",
          clientRequestId: "corrected",
        });
      const refused = yield* send("thread:missing");
      expect(refused.isError, JSON.stringify(refused.content)).toBe(true);
      const corrected = yield* send(boxThread);
      expect(corrected.isError, JSON.stringify(corrected.content)).toBe(false);
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refused linked launches keep their key free for the corrected launch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop();
      yield* linkTo(a.links, b, "full-access");
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (args: Record<string, unknown>, key: string) =>
        a.call("thread:laptop-full", "t3_thread_launch", {
          environmentId: box.environmentId,
          title: "Once",
          modelSelection,
          message: "Run",
          clientRequestId: key,
          ...args,
        });
      for (const [name, wrong, right] of [
        [
          "wrong project",
          { projectId: ProjectId.make("project:missing") },
          { projectId: boxProject },
        ],
        [
          "missing base branch",
          {
            projectId: boxProject,
            workspaceStrategy: { type: "worktree", baseRef: "no-such-branch" },
          },
          { projectId: boxProject, workspaceStrategy: { type: "worktree", baseRef: "main" } },
        ],
      ] as const) {
        const key = `launch-${name}`;
        const first = yield* launch(wrong, key);
        expect(failureOf(first), name).toMatchObject({ code: "invalid_request" });
        const repeated = yield* launch(wrong, key);
        expect(failureOf(repeated), name).toEqual(failureOf(first));
        const corrected = yield* launch(right, key);
        expect(corrected.isError, `${name}: ${JSON.stringify(corrected.content)}`).toBe(false);
        const replay = yield* launch(right, key);
        expect(replay.structuredContent, name).toMatchObject({
          replay: expect.stringContaining("Nothing new"),
        });
      }
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked refusal for a missing run keeps its key free for the corrected interrupt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");
      const interrupt = (args: Record<string, unknown>) =>
        a.call("thread:laptop-full", "t3_thread_interrupt", {
          environmentId: box.environmentId,
          threadId: boxThread,
          clientRequestId: "interrupt-run",
          ...args,
        });
      const wrong = { runId: RunId.make("run:none") };
      const first = yield* interrupt(wrong);
      expect(failureOf(first)).toMatchObject({ code: "run_not_found" });
      const repeated = yield* interrupt(wrong);
      expect(failureOf(repeated)).toEqual(failureOf(first));
      const corrected = yield* interrupt({ stop: true });
      expect(corrected.isError, JSON.stringify(corrected.content)).toBe(false);
      const replay = yield* interrupt({ stop: true });
      expect(replay.structuredContent).toMatchObject({
        replay: expect.stringContaining("Nothing new"),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked refusal for a missing schedule keeps its key free for the corrected run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");
      const runNow = (taskId: ScheduledTaskId) =>
        a.call("thread:laptop-full", "run_scheduled_task_now", {
          environmentId: box.environmentId,
          taskId,
          clientRequestId: "run-schedule",
        });
      const missing = ScheduledTaskId.make("scheduled-task:none");
      const first = yield* runNow(missing);
      expect(failureOf(first)).toMatchObject({ code: "invalid_request" });
      const repeated = yield* runNow(missing);
      expect(failureOf(repeated)).toEqual(failureOf(first));
      const corrected = yield* runNow(boxScheduledTaskId);
      expect(corrected.isError, JSON.stringify(corrected.content)).toBe(false);
      const replay = yield* runNow(boxScheduledTaskId);
      expect(replay.structuredContent).toMatchObject({
        replay: expect.stringContaining("Nothing new"),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("a linked launch retry arms its completion notice again and delivers one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const tried = yield* Queue.unbounded<string>();
      const dispatched = yield* Queue.unbounded<string>();
      const accepted = yield* Ref.make<ReadonlySet<string>>(new Set());
      const { a } = yield* setupLinked("full-access", {
        wrapThreads: (threads) => ({
          dispatch: (command) =>
            command.type === "message.dispatch" &&
            command.commandId.startsWith("server:launch-notice:")
              ? Ref.modify(attempts, (count) => [count, count + 1] as const).pipe(
                  Effect.tap(() => Queue.offer(tried, command.commandId)),
                  Effect.flatMap((count) =>
                    count === 0
                      ? Effect.die("first notice lost")
                      : Ref.modify(
                          accepted,
                          (set) =>
                            [
                              set.has(command.commandId),
                              set.has(command.commandId)
                                ? set
                                : new Set([...set, command.commandId]),
                            ] as const,
                        ).pipe(
                          Effect.tap(() => Queue.offer(dispatched, command.text)),
                          Effect.as({ sequence: 1, storedEvents: [] }),
                        ),
                  ),
                )
              : threads.dispatch(command),
        }),
      });
      const launch = () =>
        a.call("thread:laptop-full", "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Noticed",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          message: "Work",
          notifyOnCompletion: true,
          clientRequestId: "linked-notice",
        });
      const first = yield* launch();
      expect(first.isError, JSON.stringify(first.content)).toBe(false);
      const launchedId = (first.structuredContent as { threadId: ThreadId }).threadId;
      expect(Option.isSome(yield* Queue.take(tried).pipe(Effect.timeoutOption("1 second")))).toBe(
        true,
      );
      for (let retry = 0; retry < 3; retry++) {
        const replayed = yield* launch();
        expect(replayed.structuredContent).toMatchObject({
          threadId: launchedId,
          replay: expect.stringContaining("Nothing new"),
        });
        expect(Option.isSome(yield* Queue.take(tried).pipe(Effect.timeoutOption("1 second")))).toBe(
          true,
        );
        expect(
          Option.isSome(yield* Queue.take(dispatched).pipe(Effect.timeoutOption("1 second"))),
        ).toBe(true);
      }
      expect((yield* Ref.get(accepted)).size).toBe(1);
      expect(yield* Ref.get(attempts)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live.each([
  { name: "omitted", notify: undefined },
  { name: "false", notify: false },
] as const)(
  "a linked launch replay sends no completion notice when notifyOnCompletion is $name",
  ({ notify }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const notices = yield* Queue.unbounded<string>();
        const { a } = yield* setupLinked("full-access", {
          wrapThreads: (threads) => ({
            dispatch: (command) =>
              command.type === "message.dispatch" &&
              command.commandId.startsWith("server:launch-notice:")
                ? Queue.offer(notices, command.commandId).pipe(
                    Effect.andThen(threads.dispatch(command)),
                  )
                : threads.dispatch(command),
          }),
        });
        const launch = () =>
          a.call("thread:laptop-full", "t3_thread_launch", {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Quiet",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            message: "Work",
            ...(notify === undefined ? {} : { notifyOnCompletion: notify }),
            clientRequestId: "linked-quiet-notice",
          });
        const first = yield* launch();
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        const retry = yield* launch();
        expect(retry.structuredContent).toMatchObject({
          replay: expect.stringContaining("Nothing new"),
        });
        expect(
          Option.isNone(yield* Queue.take(notices).pipe(Effect.timeoutOption("1 second"))),
        ).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked launch that wrote before an invalid_request keeps its key uncertain", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access", { failLaunchAfterWrite: true });
      const args = {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Once",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        clientRequestId: "wrote-then-refused",
      };
      const first = yield* a.call("thread:laptop-full", "t3_thread_launch", args);
      const refused = failureOf(first);
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect(refused).not.toHaveProperty("nothingWritten");
      const retry = yield* a.call("thread:laptop-full", "t3_thread_launch", args);
      expect(failureOf(retry)).toMatchObject({ code: "orchestration_error" });
      expect(failureOf(retry)?.message).toContain("may already have reached");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded launch's identity after the provider credential is renewed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop();
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const args = {
        environmentId: box.environmentId,
        projectId: boxProject,
        title: "Run once",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        message: "Run the suite.",
        clientRequestId: "launch-after-restart",
      };
      for (const session of ["provider:before-restart", "provider:after-restart"]) {
        const result = yield* a.call(
          "thread:laptop-full",
          "t3_thread_launch",
          args,
          undefined,
          session,
        );
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
      }
      const different = yield* a.call("thread:laptop-full", "t3_thread_launch", {
        ...args,
        message: "Other",
      });
      expect(failureOf(different)).toMatchObject({ code: "invalid_request" });
      expect((yield* Ref.get(seen)).launches).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not alias newline-containing caller and request keys", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop();
      yield* linkTo(a.links, b, "full-access");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      for (const [caller, clientRequestId] of [
        ["thread:a\nb", "c"],
        ["thread:a", "b\nc"],
      ]) {
        const result = yield* a.call(caller!, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Distinct work.",
          clientRequestId,
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
      }
      const [first, second] = (yield* Ref.get(seen)).sends;
      expect(second?.commandId).not.toBe(first?.commandId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      // Only this server's own services may name a parent or a workflow run there.
      const claimingArguments = {
        delegatedFrom: {
          environmentId: laptop.environmentId,
          threadId: "thread:laptop-plan",
          title: "Laptop thread",
        },
        workflowRun: {
          environmentId: laptop.environmentId,
          runId: "run",
          workflow: "fix",
          step: "write",
        },
      };
      const first = yield* launch("thread:laptop-plan", claimingArguments);
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan", claimingArguments);
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(launched?.delegatedFrom).toBeUndefined();
      expect(launched?.workflowRun).toBeUndefined();
      expect(relaunched).toBeUndefined();
      expect(retried.structuredContent).toMatchObject({
        threadId: launched?.threadId,
        replay: expect.stringContaining("Nothing new"),
      });
      expect(first.structuredContent).not.toHaveProperty("next");

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", {
        interactionMode: "default",
        clientRequestId: "escalate",
      });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(1);

      // An outside client here has no thread to wake, so it is told how to follow the run there.
      const outside = yield* a.callAsClient(
        "t3_thread_launch",
        {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
        },
        "full-access",
      );
      const { threadId, runId, next } = outside.structuredContent as Record<string, string>;
      expect(next).toContain(
        JSON.stringify({
          environmentId: box.environmentId,
          threadId,
          runId,
          untilDelegatedWorkSettled: true,
        }),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const configured = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
        modelSelection: { instanceId: "codex", model: "gpt-5" },
      });
      expect(configured.isError, JSON.stringify(configured.content)).toBe(false);
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
        modelSelection: { instanceId: "codex", model: "gpt-5" },
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.model-selection.set ${boxThread}`,
        `thread.archive ${boxThread}`,
      ]);
      // A cursorless read from an agent here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // The link carries the full result, which an older version needs; the agent here gets it short.
      const item = {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "turn-item:box",
      };
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", item);
      expect(itemRead.structuredContent).toMatchObject({
        thread: { threadId: boxThread, title: expect.any(String), link: expect.any(String) },
      });
      expect(JSON.stringify(itemRead.structuredContent)).not.toContain('"runtimeMode"');
      const clientItemRead = yield* a.callAsClient("t3_thread_read", item);
      expect(clientItemRead.structuredContent).toMatchObject({ thread: { runtimeMode: "auto" } });

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_configure", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_configure",
          {
            environmentId: box.environmentId,
            threadId: boxThread,
            modelSelection: { instanceId: "codex", model: "gpt-5" },
          },
        ],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
