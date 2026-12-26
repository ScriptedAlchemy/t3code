import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts/orchestrationV2";

// Persisted titles also identify delivery warnings from older servers in the timeline.
export const UNCONFIRMED_DELIVERY_TITLES = {
  steer: "Steer delivery not confirmed",
  message: "Message delivery not confirmed",
} as const;

// Local ordinals do not order inherited rows. Insert retained cards without reordering
// the selected window or changing the cursors that describe its history and prompt gap.
export function includeRetainedHistoryRows(
  retainedRows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  if (retainedRows.length === 0) return visible;
  const retained = new Set(
    visible.filter((row) => row.visibility === "local").map((row) => row.sourceItemId),
  );
  const missing = retainedRows.filter((row) => !retained.has(row.sourceItemId));
  const rows: OrchestrationV2ProjectedTurnItem[] = [];
  let next = 0;
  for (const row of visible) {
    if (row.visibility === "local") {
      while (next < missing.length && missing[next]!.item.ordinal < row.item.ordinal) {
        rows.push(missing[next++]!);
      }
    }
    rows.push(row);
  }
  return rows.concat(missing.slice(next));
}

export function withPreviousProviderTurnUsage(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  next: OrchestrationV2ProviderTurn,
): OrchestrationV2ProviderTurn {
  if (next.tokenUsage !== undefined) return next;
  // OpenCode's final step report omits the context size if the session compacted after that step.
  if (
    next.nativeTurnRef?.driver === "opencode" &&
    next.completedAt !== null &&
    next.turnTokenUsage !== undefined
  )
    return next;
  const tokenUsage = turns.find((turn) => turn.id === next.id)?.tokenUsage;
  return tokenUsage === undefined ? next : { ...next, tokenUsage };
}

type TimelineRun = Pick<OrchestrationV2Run, "id" | "status"> &
  Partial<Pick<OrchestrationV2Run, "userMessageId">> & {
    readonly startedAt?: OrchestrationV2Run["startedAt"] | string;
  };
type TimelineRunAttempt = Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "status">;
type TimelineTurnItem = Pick<OrchestrationV2TurnItem, "type" | "runId" | "nodeId"> & {
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
  readonly messageId?: OrchestrationV2ConversationMessage["id"];
};

function isOrchestrationV2SupersededInterrupt(input: {
  readonly item: TimelineTurnItem;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  if (item.type !== "run_interrupt_result" || item.runId === null || item.nodeId === null) {
    return false;
  }

  const isSuperseded = input.attempts.some(
    (attempt) =>
      attempt.runId === item.runId &&
      attempt.rootNodeId === item.nodeId &&
      attempt.status === "superseded",
  );
  if (!isSuperseded) {
    return false;
  }

  // Show paired stop-then-steer results; hide legacy plain-steer results without matching requests.
  const hasMatchingRequest = input.items.some(
    (candidate) =>
      candidate.type === "run_interrupt_request" &&
      candidate.status !== "cancelled" &&
      candidate.runId === item.runId,
  );
  return !hasMatchingRequest;
}

/**
 * Whether a queued message never reached an agent: it still waits, or was deleted before its run
 * started. A run waits again when the server stops before it sends a message that restarted the
 * turn. Only a turn already in progress can be restarted, so any earlier message was delivered.
 * ProjectionStore and ThreadSearch repeat this rule in SQL.
 */
export function isUndeliveredQueuedMessage(
  item: TimelineTurnItem,
  run: Omit<TimelineRun, "id"> | undefined,
): boolean {
  return (
    item.type === "user_message" &&
    item.inputIntent === "queued_turn" &&
    run !== undefined &&
    (run.status === "queued" || (run.status === "cancelled" && run.startedAt == null)) &&
    (item.messageId === undefined || item.messageId === run.userMessageId)
  );
}

export function isOrchestrationV2TurnItemVisible(input: {
  readonly item: TimelineTurnItem;
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  // Runs are in ordinal order, so a streaming item's run is usually the last one.
  const run = item.runId === null ? undefined : input.runs.findLast(({ id }) => id === item.runId);
  if (run?.status === "rolled_back") return false;

  // A steer can return to the queue before delivery. Keep its retained item out
  // of conversation history until its run starts; cancelled undelivered inputs stay hidden.
  if (isUndeliveredQueuedMessage(item, run)) return false;

  return !isOrchestrationV2SupersededInterrupt({
    item,
    attempts: input.attempts,
    items: input.items,
  });
}

export function createOrchestrationV2TurnItemVisibility(input: {
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): (item: TimelineTurnItem) => boolean {
  const hidingRuns = new Map<TimelineRun["id"], TimelineRun>();
  for (const run of input.runs) {
    if (["rolled_back", "queued", "cancelled"].includes(run.status)) hidingRuns.set(run.id, run);
    else hidingRuns.delete(run.id);
  }
  const supersededRoots = new Map<
    TimelineRunAttempt["runId"],
    Set<TimelineRunAttempt["rootNodeId"]>
  >();
  for (const attempt of input.attempts) {
    if (attempt.status !== "superseded") continue;
    let roots = supersededRoots.get(attempt.runId);
    if (roots === undefined) supersededRoots.set(attempt.runId, (roots = new Set()));
    roots.add(attempt.rootNodeId);
  }
  if (hidingRuns.size === 0 && supersededRoots.size === 0) return () => true;
  const interruptRuns = new Set<TimelineTurnItem["runId"]>();
  if (supersededRoots.size > 0) {
    for (const item of input.items) {
      if (item.type === "run_interrupt_request" && item.status !== "cancelled") {
        interruptRuns.add(item.runId);
      }
    }
  }
  return (item) => {
    const run = item.runId === null ? undefined : hidingRuns.get(item.runId);
    if (run?.status === "rolled_back" || isUndeliveredQueuedMessage(item, run)) return false;
    return !(
      item.type === "run_interrupt_result" &&
      item.runId !== null &&
      item.nodeId !== null &&
      supersededRoots.get(item.runId)?.has(item.nodeId) === true &&
      !interruptRuns.has(item.runId)
    );
  };
}

const INTERIM_NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i;
// "Let me" also opens answers and sign-offs, such as "Let me be clear: ..." or "Let me know ...".
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summari[sz]e|explain|clarify|recap|answer|restate|reiterate)\b/i;

/** First-person progress notes such as "Let me check" or "I'm running". English only. */
export function looksLikeInterimNarration(text: string): boolean {
  const trimmed = text.trim();
  return INTERIM_NARRATION_START_RE.test(trimmed) && !ANSWER_OPENER_RE.test(trimmed);
}
