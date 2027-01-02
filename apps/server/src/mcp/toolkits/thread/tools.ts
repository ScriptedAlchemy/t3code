import {
  ScheduledTaskId,
  TrimmedNonEmptyString,
  RuntimeRequestId,
  IsoDateTime,
  ThreadId,
  NodeId,
  RunId,
  RunAttemptId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ThreadForkSourcePoint,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2RunStatus,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpCaptainClaimInput,
  OrchestratorMcpCaptainClaimResult,
  OrchestratorMcpDelegationClaimsInput,
  OrchestratorMcpDelegationClaimsResult,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
  clampedPositiveInt,
} from "@t3tools/contracts/orchestratorMcp";
import {
  RuntimeMode,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import {
  OrchestrationSearchThreadsInput,
  OrchestrationSearchThreadsResult,
  OrchestrationThreadSearchMatch,
} from "@t3tools/contracts/threadSearch";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as CaptainClaims from "../../../peer/CaptainClaims.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadOrganizeTool = Tool.make("t3_thread_organize", {
  description:
    "Pin, snooze, settle, archive, or mark a thread unread. Omit `threadId` for this thread, `snoozedUntil` to never wake. This thread settles or archives at turn end; a failed turn or queued message cancels it.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals([
      "pin",
      "unpin",
      "snooze",
      "unsnooze",
      "settle",
      "unsettle",
      "archive",
      "unarchive",
      "mark_unread",
    ]),
    snoozedUntil: Schema.optional(IsoDateTime),
  }),
  success: Schema.Union([
    OrchestrationV2DispatchCommandResult,
    Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
    Schema.Struct({ archivesWhenTurnEnds: Schema.Literal(true) }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Organize a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true);

const commandTool = {
  success: OrchestrationV2DispatchCommandResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
};
// Its own tool, so a machine with Labs → Thread groups off advertises nothing about groups.
const ThreadGroupTool = Tool.make("t3_thread_group", {
  ...commandTool,
  description:
    'Put a thread in a group, or take it out. Omit `threadId` for this thread. `group` needs `group` {id, name, icon?}: threads that share an id form one group across projects and machines. Reuse a group by passing its id, name and icon exactly as `t3_thread_list` shows them, or use a new UUID and a short topic name. For a new group, set `icon` {kind: "lucide", name, color}: the Lucide name that best fits the work (any name on lucide.dev, such as credit-card, flask-conical or rocket) and a color other groups do not use. Changing a group\'s name or icon updates one thread: apply it to every member. To organize loose threads, list with `allProjects` and group only threads that have no group. A thread in another group needs `ungroup` first.',
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    action: Schema.Literals(["group", "ungroup"]),
    group: Schema.optional(ThreadGroup),
  }),
})
  .annotate(Tool.Title, "Group a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWhileThreadGroupsOff);

const CaptainThreadTool = Tool.make("t3_captain_thread", {
  ...commandTool,
  description:
    "Take over a user thread or give back one you run. Use only when the user asks. `take_over`: move it under you with its history; no turn starts; active work goes on and wakes you when done. `give_back`: return it to the user; it goes on and stops reporting.",
  parameters: Schema.Struct({
    threadId: ThreadId,
    // Not `OrchestratorMcpEnvironmentTarget`: the call stays with the captain and names the thread's.
    environmentId: Schema.optional(EnvironmentId),
    action: Schema.Literals(["take_over", "give_back"]),
  }),
  dependencies: [...commandTool.dependencies, CaptainClaims.CaptainClaims],
})
  .annotate(Tool.Title, "Take over a thread")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.captainsOnly);

const queueEntry = Schema.Struct({
  queuedRunId: RunId,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const QUEUE_READ_ACTIONS = ["list", "read"] as const;
const QueueTool = Tool.make("t3_queue", {
  ...commandTool,
  description:
    "Manage queued messages (default: this thread). list in send order with cursor/limit; read up to 16,000 chars; edit text without changing attachments; cancel; reorder before beforeRunId (null: end); promote_to_steer: steer with it now. Only if asked to interrupt for a skill, pass list's targetRunId and restartForSkillAttemptId. Writes require a queued run.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...QUEUE_READ_ACTIONS,
      "edit",
      "cancel",
      "reorder",
      "promote_to_steer",
    ]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    queuedRunId: Schema.optional(RunId),
    text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
    beforeRunId: Schema.optional(Schema.NullOr(RunId)).annotateKey({ advertiseNull: true }),
    targetRunId: Schema.optional(RunId),
    restartForSkillAttemptId: Schema.optional(RunAttemptId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
  }),
  success: Schema.Union([
    Schema.Struct({
      items: Schema.Array(queueEntry),
      nextCursor: Schema.NullOr(NonNegativeInt),
      targetRunId: Schema.optional(RunId),
      restartForSkillAttemptId: Schema.optional(RunAttemptId),
    }),
    queueEntry,
    Schema.Struct({
      ...OrchestrationV2DispatchCommandResult.fields,
      note: Schema.optional(Schema.String),
    }),
    Schema.Struct({ delivery: Schema.Literal("steered") }),
  ]),
}).annotate(Tool.Destructive, true);

const question = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  minSelections: Schema.optional(PositiveInt),
  maxSelections: Schema.optional(PositiveInt),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});
const PendingRequestTool = Tool.make("t3_pending_request", {
  ...commandTool,
  description:
    "Pending user questions in a thread. Omit `threadId` for this thread. list: their ids; approvals are not listed. read: one by `requestId`. respond: answer another thread's with `answers`; this cannot approve a permission request. withdraw: take back one you asked with `ask_user`.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "respond", "withdraw"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    requestId: Schema.optional(RuntimeRequestId),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  success: Schema.Union([
    Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) }),
    Schema.Struct({ requestId: RuntimeRequestId, questions: Schema.Array(question) }),
    Schema.Struct({
      ...OrchestrationV2DispatchCommandResult.fields,
      /** For a linked caller: the run the answer started or queued, unless a running turn took it. */
      started: Schema.optional(
        Schema.Struct({
          runId: RunId,
          status: OrchestrationV2RunStatus,
          message: Schema.String,
        }),
      ),
      /** The follow-up task recorded here for that run. */
      taskId: Schema.optional(NodeId),
    }),
  ]),
  dependencies: [...commandTool.dependencies, RemoteDelegation.RemoteDelegation],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const AskUserTool = Tool.make("ask_user", {
  ...commandTool,
  description:
    "Ask the user without stopping: this returns at once, and the answer arrives later as a message. Use it when other work does not depend on the answer. Ask only what the task, the code or another agent cannot settle. Put the option you recommend first.",
  parameters: Schema.Struct({
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
      description: "Retry key.",
    }),
    questions: Schema.NonEmptyArray(
      Schema.Struct({
        header: TrimmedNonEmptyString.annotate({ description: "One or two words." }),
        question: TrimmedNonEmptyString,
        options: Schema.Array(
          Schema.Struct({ label: TrimmedNonEmptyString, description: TrimmedNonEmptyString }),
        ).annotate({ description: "Empty for a free answer." }),
        multiSelect: Schema.optional(Schema.Boolean),
      }),
    ).check(Schema.isMaxLength(3)),
  }),
  success: Schema.Struct({ requestId: RuntimeRequestId, next: Schema.String }),
  dependencies: [...commandTool.dependencies, Digest.Digest],
})
  // It writes only the caller's own thread, so a read-only or plan-mode agent can still ask.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const threadConfiguration = Schema.Struct({
  threadId: ThreadId,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
const ThreadConfigureTool = Tool.make("t3_thread_configure", {
  ...commandTool,
  description:
    "Read a thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`. Omit `threadId` for this thread. Permission modes stay. Values from `orchestrator_capabilities`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
  }),
  success: Schema.Union([threadConfiguration, OrchestrationV2DispatchCommandResult]),
  dependencies: [...commandTool.dependencies, ProviderRegistry.ProviderRegistry],
}).annotate(Tool.Destructive, true);

const ThreadTransferTool = Tool.make("t3_thread_transfer", {
  ...commandTool,
  description:
    "Move thread context (default: here). fork copies sourcePoint (default latest stable run) to a new thread with the same setup, without running a turn; merge_back copies into a related same-project targetThreadId; status lists transfers.",
  parameters: Schema.Struct({
    action: Schema.Literals(["fork", "merge_back", "status"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadId: Schema.optional(ThreadId),
    sourcePoint: Schema.optional(OrchestrationV2ThreadForkSourcePoint),
    targetThreadId: Schema.optional(ThreadId),
    title: Schema.optional(TrimmedNonEmptyString),
  }),
  success: Schema.Union([
    Schema.Struct({ sequence: NonNegativeInt, targetThreadId: ThreadId }),
    Schema.Struct({
      transfers: Schema.Array(
        Schema.Struct({
          id: OrchestrationV2ContextTransfer.fields.id,
          sourceThreadId: OrchestrationV2ContextTransfer.fields.sourceThreadId,
          targetThreadId: OrchestrationV2ContextTransfer.fields.targetThreadId,
          status: OrchestrationV2ContextTransfer.fields.status,
        }),
      ),
    }),
  ]),
}).annotate(Tool.Destructive, true);

const ThreadSearchTool = Tool.make("t3_thread_search", {
  ...commandTool,
  description:
    "Find finished messages with all query words in one message. Set personOnly=true for what a person typed, including in child threads: returns each matching message, literal hits first and spelling or word-form variants marked approximate. Quote phrases for literal matching. Pass threadId to narrow the message search. Otherwise one hit per thread; source=messages skips related sources and source=threads searches active threads. Limit 1–50. Defaults to your project, else all; includeArchived=true includes archives. Page with nextCursor and unchanged query/scope. Read via t3_thread_read with itemId and view=activity.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...OrchestrationSearchThreadsInput.fields,
    projectId: Schema.optional(ProjectId),
    threadId: Schema.optional(ThreadId),
    personOnly: Schema.optional(Schema.Boolean),
    source: Schema.optional(Schema.Literals(["messages", "threads"])),
  }),
  success: Schema.Struct({
    ...OrchestrationSearchThreadsResult.fields,
    currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
    matches: Schema.Array(
      Schema.Union([
        Schema.Struct({
          ...OrchestrationThreadSearchMatch.fields,
          link: Schema.optional(Schema.String),
        }),
        Schema.Struct({
          threadId: OrchestrationThreadSearchMatch.fields.threadId,
          projectId: OrchestrationThreadSearchMatch.fields.projectId,
          title: Schema.String,
          source: Schema.Literals(["title", "user", "assistant"]),
          provenance: OrchestrationThreadSearchMatch.fields.provenance,
          snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
          messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
          link: Schema.optional(Schema.String),
        }),
      ]),
    ),
  }),
  dependencies: [...commandTool.dependencies, ThreadSearch.ThreadSearch],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ScheduledTaskRunTool = Tool.make("run_scheduled_task_now", {
  ...commandTool,
  description: "Run a scheduled task now. Returns its thread, null if not started, before it ends.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    taskId: ScheduledTaskId,
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId).annotate({
      description: "Retry key.",
    }),
  }),
  success: Schema.Struct({
    taskId: ScheduledTaskId,
    threadId: ScheduledTask.fields.threadId,
    link: Schema.optional(Schema.String),
    lastRunStatus: ScheduledTask.fields.lastRunStatus,
    lastRunQueued: ScheduledTask.fields.lastRunQueued,
    lastRunError: ScheduledTask.fields.lastRunError,
    runCount: NonNegativeInt,
    nextRunAt: ScheduledTask.fields.nextRunAt,
  }),
  dependencies: [...commandTool.dependencies, ScheduledTaskService.ScheduledTaskService],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SubmitOutputTool = Tool.make("t3_submit_output", {
  ...commandTool,
  description:
    "Return this turn's result as data, when the message asked for one. `json`: JSON text matching the schema it gave. A rejection says what did not fit; fix it and call again.",
  // Stored on the run, which every client of the thread holds.
  parameters: Schema.Struct({ json: Schema.String.check(Schema.isMaxLength(200000)) }),
  success: Schema.Struct({ runId: RunId }),
})
  // It writes only the caller's own run, so a read-only or plan-mode agent can still answer.
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadDelegationClaimsTool = Tool.make("t3_thread_delegation_claims", {
  ...commandTool,
  description:
    "List the threads here that claim a parent in `parentEnvironmentId`, or release the claims in `release` so those threads stand on their own.",
  parameters: OrchestratorMcpDelegationClaimsInput,
  success: OrchestratorMcpDelegationClaimsResult,
  dependencies: [...commandTool.dependencies, RemoteDelegation.RemoteDelegation],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

const ThreadCaptainClaimTool = Tool.make("t3_thread_captain_claim", {
  ...commandTool,
  description: "Hand a thread here to a captain in the calling environment, or release it.",
  parameters: OrchestratorMcpCaptainClaimInput,
  success: OrchestratorMcpCaptainClaimResult,
  dependencies: [...commandTool.dependencies, CaptainClaims.CaptainClaims],
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ThreadToolkit = Toolkit.make(
  ScheduledTaskRunTool,
  ThreadSearchTool,
  ThreadConfigureTool,
  ThreadTransferTool,
  ThreadOrganizeTool,
  CaptainThreadTool,
  ThreadGroupTool,
  PendingRequestTool,
  AskUserTool,
  QueueTool,
  SubmitOutputTool,
  ThreadDelegationClaimsTool,
  ThreadCaptainClaimTool,
);
