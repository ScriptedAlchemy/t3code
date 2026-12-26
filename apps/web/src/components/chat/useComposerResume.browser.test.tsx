import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({
  startedTurn: null as ReturnType<typeof deferred<unknown>> | null,
}));

rs.mock(import("../../state/use-orchestration-command"), () => ({
  ...rs.requireActual<typeof import("../../state/use-orchestration-command")>(
    "../../state/use-orchestration-command",
  ),
  useOrchestrationCommand: (() => async (value: { readonly input: unknown }) => {
    state.startedTurn?.resolve(value.input);
    return AsyncResult.success(undefined);
  }) as never,
}));

import { render } from "../../../test/render";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerResume } from "./useComposerResume";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function setup() {
  const startedTurn = deferred<unknown>();
  state.startedTurn = startedTurn;
  return { startedTurn };
}

const threadA = ThreadId.make("thread:a");
const threadAModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const threadBModel = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" };

function composerShowing(
  selectedModelSelection: typeof threadAModel,
  interactionMode?: ProviderInteractionMode,
) {
  return { getSendContext: () => ({ selectedModelSelection, interactionMode }) } as never;
}

function ResumeButton(props: {
  readonly composerRef: ComposerHandleRef;
  readonly persistSettings: () => Promise<AtomCommandResult<void, unknown>>;
}) {
  const { onResume } = useComposerResume({
    environmentId: EnvironmentId.make("environment:test"),
    routeThreadKey: "environment:test:thread:a",
    currentRouteThreadKeyRef: { current: "environment:test:thread:a" },
    activeThread: { id: threadA } as never,
    resumableRunId: RunId.make("run:interrupted"),
    hasHeldQueuedRuns: false,
    canResume: true,
    isSendBusy: false,
    isRevertingCheckpoint: false,
    threadDetailLoading: false,
    activeEnvironmentUnavailable: false,
    runtimeMode: "full-access",
    interactionMode: "default",
    localCheckoutBranchMismatch: null,
    composerRef: props.composerRef,
    persistThreadSettingsForNextTurn: props.persistSettings,
    clearUsageLimitsFor: () => undefined,
    scrollToEnd: () => undefined,
    setThreadError: () => undefined,
  });
  return (
    <button type="button" onClick={() => void onResume()}>
      Resume
    </button>
  );
}

it.each(["plan", undefined] as const)(
  "retains the resumed thread's model and %s interaction mode after navigation",
  async (interactionMode) => {
    const { startedTurn } = setup();
    const settingsPersisted = deferred<AtomCommandResult<void, unknown>>();
    // ChatView keeps one composer across thread routes, so its ref follows navigation.
    const composerRef: ComposerHandleRef = {
      current: composerShowing(threadAModel, interactionMode),
    };
    const persistSettings = rs.fn(() => settingsPersisted.promise);
    await using screen = await render(
      <ResumeButton composerRef={composerRef} persistSettings={persistSettings} />,
    );

    await screen.getByRole("button", { name: "Resume" }).click();
    composerRef.current = composerShowing(
      threadBModel,
      interactionMode === "plan" ? "default" : "plan",
    );
    settingsPersisted.resolve(AsyncResult.success(undefined));

    expect(await startedTurn.promise).toMatchObject({
      threadId: threadA,
      manualContinuationOfRunId: "run:interrupted",
      modelSelection: threadAModel,
      interactionMode: interactionMode ?? "default",
    });
    expect(persistSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: threadA,
        interactionMode: interactionMode ?? "default",
      }),
    );
  },
);
