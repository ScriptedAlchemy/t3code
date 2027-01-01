import type { ComposerIntent } from "@t3tools/plugin-api/ui";
import type { ComposerReleaseOwner, ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { decideSend, type IntentAnswer, type SendDecision } from "./intentRules.ts";
import type { ComposerIntentMount } from "./protocol.ts";

/**
 * Runs the admitted releases' composer intent hooks over one send, as web's composer does before
 * a provider turn: ordered prepare transforms first, then the validators on what they produced.
 * Hooks of releases the host did not admit never run. A hook that throws answers `failed`, which
 * the host treats as a rejected send.
 */
export function answerComposerIntent(
  registry: Pick<ComposerUiRegistry, "prepare" | "validate">,
  mount: ComposerIntentMount,
): IntentAnswer | "failed" {
  const { planModeAvailable: _planModeAvailable, ...composer } = mount.composer;
  const intent: ComposerIntent = {
    snapshot: {
      ...composer,
      environmentId: mount.scope.environmentId,
      projectId: mount.scope.projectId,
      threadId: mount.scope.threadId,
    },
    submissionTarget: mount.submissionTarget,
    ...(mount.dispatchMode === undefined ? {} : { dispatchMode: mount.dispatchMode }),
  };
  const admit = (owner: ComposerReleaseOwner) =>
    mount.admitted.some(
      (release) => release.pluginId === owner.pluginId && release.releaseId === owner.releaseId,
    );
  try {
    const prepared = mount.prepare
      ? registry.prepare(intent, admit)
      : ({ decision: "allow", intent } as const);
    if (prepared.decision === "reject") return rejected(prepared);
    const validated = registry.validate(prepared.intent, admit);
    if (validated.decision === "reject") return rejected(validated);
    const { text } = prepared.intent.snapshot;
    const { dispatchMode } = prepared.intent;
    return {
      decision: "allow",
      ...(text === intent.snapshot.text ? {} : { text }),
      ...(dispatchMode === undefined || dispatchMode === intent.dispatchMode
        ? {}
        : { dispatchMode }),
    };
  } catch {
    return "failed";
  }
}

const rejected = (result: {
  readonly message: string;
  readonly contributionId?: string;
}): IntentAnswer => ({
  decision: "reject",
  message: result.message,
  ...(result.contributionId === undefined ? {} : { contributionId: result.contributionId }),
});

/** How long a send waits for the intent page before it is rejected. */
export const INTENT_ANSWER_TIMEOUT_MS = 15_000;

/**
 * One gated send's wait for its page. Settles once, with the first of the page's answer, its
 * failure or the host's timeout, as `decideSend` decides.
 */
export function startIntentWait(
  original: Parameters<typeof decideSend>[0],
  settle: (decision: SendDecision) => void,
) {
  let done = false;
  const finish = (answer: IntentAnswer | "failed" | "timeout") => {
    if (done) return;
    done = true;
    settle(decideSend(original, answer));
  };
  return {
    answer: (answer: IntentAnswer) => finish(answer),
    fail: () => finish("failed"),
    timeOut: () => finish("timeout"),
  };
}
