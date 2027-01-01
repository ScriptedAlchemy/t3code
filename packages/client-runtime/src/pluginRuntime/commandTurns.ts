import type {
  EnvironmentId,
  MessageId,
  PlanId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2PlanArtifact } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import { truncate } from "@t3tools/shared/String";

import type {
  CreateThreadInput,
  DeleteThreadInput,
  StartThreadTurnInput,
} from "../operations/index.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "../state/models.ts";
import type { AtomCommandResult } from "../state/runtime.ts";
import type { PluginTurn } from "./commandRules.ts";
import type { WorkspaceTurnAnswer } from "./workspacePanelProtocol.ts";

/**
 * The newest run's proposed plan while nothing has implemented it: the one plan a composer's
 * commands may implement. Web's composer and both mobile clients read it here.
 */
export function activeProposedPlan(
  structure: {
    readonly runs: ReadonlyArray<{ readonly id: string; readonly ordinal: number }>;
    readonly plans: ReadonlyArray<OrchestrationV2PlanArtifact>;
  } | null,
): Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }> | null {
  if (structure === null) return null;
  const ordinals = new Map(structure.runs.map((run) => [run.id, run.ordinal]));
  // `filter` already copies, so sorting in place leaves the projection alone.
  const plan = structure.plans
    .filter(
      (candidate): candidate is Extract<typeof candidate, { readonly kind: "proposed_plan" }> =>
        candidate.kind === "proposed_plan",
    )
    .sort(
      (left, right) =>
        (ordinals.get(left.runId!) ?? -1) - (ordinals.get(right.runId!) ?? -1) ||
        left.id.localeCompare(right.id),
    )
    .at(-1);
  return plan?.status === "active" ? plan : null;
}

/** The thread's plan as a command sees it, or null while the thread works. */
export function commandProposedPlan(
  plan: Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }> | null,
  idle: boolean,
) {
  return plan === null || !idle
    ? null
    : { id: plan.id, title: proposedPlanTitle(plan.markdown) ?? null, markdown: plan.markdown };
}

type Command<Input> = (request: {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}) => Promise<AtomCommandResult<unknown, unknown>>;

/** The thread a command's composer is on, as its turn and any new thread start from it. */
export interface PluginTurnThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Web's `useComposerThreadHost` turn: a plan names this thread as its owner, even from a new
 * thread, which starts in the same checkout and is removed again if its turn is refused.
 * Resolves the thread the turn started on, or null.
 */
export async function startPluginTurn(input: {
  readonly turn: PluginTurn;
  readonly thread: PluginTurnThread;
  readonly modelSelection: ModelSelection;
  readonly newThreadId: () => ThreadId;
  readonly newMessageId: () => MessageId;
  readonly now: () => string;
  readonly create: Command<CreateThreadInput>;
  readonly startTurn: Command<StartThreadTurnInput>;
  readonly remove: Command<DeleteThreadInput>;
}): Promise<ThreadId | null> {
  const { turn, thread } = input;
  const { environmentId } = thread;
  const createdAt = input.now();
  const interactionMode = turn.interactionMode ?? thread.interactionMode;
  const message = {
    messageId: input.newMessageId(),
    role: "user" as const,
    text: turn.text,
    attachments: [],
  };
  const plan =
    turn.implementsPlanId === null
      ? {}
      : { sourceProposedPlan: { threadId: thread.id, planId: turn.implementsPlanId as PlanId } };
  if (turn.newThreadTitle === null) {
    const result = await input.startTurn({
      environmentId,
      input: {
        threadId: thread.id,
        message,
        modelSelection: input.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode,
        createdAt,
        ...plan,
      },
    });
    return result._tag === "Success" ? thread.id : null;
  }
  const threadId = input.newThreadId();
  const title = truncate(turn.newThreadTitle || thread.title);
  const created = await input.create({
    environmentId,
    input: {
      threadId,
      projectId: thread.projectId,
      title,
      modelSelection: input.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      createdAt,
    },
  });
  if (created._tag !== "Success") return null;
  const started = await input.startTurn({
    environmentId,
    input: {
      threadId,
      message,
      titleSeed: title,
      modelSelection: input.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode,
      createdAt,
      ...plan,
    },
  });
  if (started._tag === "Success") return threadId;
  // Only an empty thread is removed: once a turn started, its thread has work in it.
  await input.remove({ environmentId, input: { threadId, onlyIfUnused: true } });
  return null;
}

/**
 * Why a panel may not start a turn on its thread now, or null when it may: web's `canStartTurn`,
 * read from the thread's row because a phone shows a panel without its composer.
 */
export function panelTurnRefusal(
  thread: Pick<
    EnvironmentThreadShell,
    "runtime" | "hasPendingApprovals" | "hasPendingUserInput"
  > | null,
  canOperate: boolean,
): Extract<WorkspaceTurnAnswer, { readonly status: "refused" }> | null {
  if (!canOperate) return { status: "refused", reason: "permission-denied" };
  if (thread === null) return { status: "refused", reason: "unavailable" };
  return threadRuntimeIsActive(thread.runtime) ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput
    ? { status: "refused", reason: "busy" }
    : null;
}
