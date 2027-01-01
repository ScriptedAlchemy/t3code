/** A release's composer intent hook, as its public declaration lists it. */
export interface DeclaredIntentHook {
  readonly pluginId: string;
  readonly releaseId: string;
}

/**
 * Whether a send must pass the plugin runtime's intent gate first: web runs the prepare and
 * validate hooks of every admitted release before a provider turn. While the client still reads
 * which releases declare hooks, it cannot tell, so it gates.
 */
export function sendNeedsIntentGate(input: {
  readonly selection: "loading" | "disconnected" | "read";
  readonly declared: ReadonlyArray<DeclaredIntentHook>;
  readonly admitted: ReadonlyArray<DeclaredIntentHook>;
  readonly submissionTarget: "provider-turn" | "pending-user-input";
}): boolean {
  if (input.submissionTarget === "pending-user-input") return false;
  if (input.selection === "loading") return true;
  return input.declared.some((hook) =>
    input.admitted.some(
      (release) => release.pluginId === hook.pluginId && release.releaseId === hook.releaseId,
    ),
  );
}

/** The host takes the page's first answer and ignores any later one. */
export const takesIntentAnswer = (settled: boolean) => !settled;

export type IntentAnswer =
  | {
      readonly decision: "allow";
      readonly text?: string;
      readonly dispatchMode?: "auto" | "queue" | "steer" | "restart";
    }
  | { readonly decision: "reject"; readonly message: string; readonly contributionId?: string };

export type SendDecision =
  | {
      readonly decision: "allow";
      readonly text: string;
      readonly dispatchMode: "auto" | "queue" | "steer" | "restart" | undefined;
    }
  /** `message` is null when no hook answered, so the host says the extensions could not check. */
  | { readonly decision: "reject"; readonly message: string | null };

/**
 * What a gated send does. It fails closed: a page that failed, crashed, timed out or never
 * answered rejects the send, as a missing required hook does on web.
 */
export function decideSend(
  original: {
    readonly text: string;
    readonly dispatchMode: "auto" | "queue" | "steer" | "restart" | undefined;
  },
  answer: IntentAnswer | "failed" | "timeout",
): SendDecision {
  if (answer === "failed" || answer === "timeout") return { decision: "reject", message: null };
  if (answer.decision === "reject") return { decision: "reject", message: answer.message };
  return {
    decision: "allow",
    text: answer.text ?? original.text,
    dispatchMode: answer.dispatchMode ?? original.dispatchMode,
  };
}

/**
 * Whether a send that waited for its intent hooks may still go out. Its callback holds the draft
 * as it was when sent; a newer draft, another draft key or a closed composer means the user moved
 * on, and sending the checked text then would send a stale draft.
 */
export const gatedSendStillCurrent = (input: {
  readonly draftKeyAtSend: string;
  readonly draftKeyNow: string | null;
  readonly textAtSend: string;
  readonly textNow: string;
}) => input.draftKeyNow === input.draftKeyAtSend && input.textNow === input.textAtSend;
