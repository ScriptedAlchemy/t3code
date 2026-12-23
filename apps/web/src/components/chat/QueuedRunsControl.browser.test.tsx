import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { RunId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const state = rs.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  commandCalls: 0,
}));

rs.mock(import("@t3tools/client-runtime/state/thread-workflows"), () => ({
  ...actualT3toolsClientRuntimeStateThreadWorkflows,
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

rs.mock(import("../../state/entities"), () => ({
  ...actualStateEntities,
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

rs.mock(import("../../state/environments"), () => ({
  ...actualStateEnvironments,
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? { environmentId } : null) as never,
}));

rs.mock(import("../../state/query"), () => ({
  ...actualStateQuery,
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// The thread detail atoms are real, fed by one state atom the test writes.
rs.mock(import("../../state/threads"), () => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    t3toolsClientRuntimeStateThreads;
  const { AsyncResult, Atom } = effectReactivity;
  const Option = effectOption;
  const { makeThreadProjectionFixture } = testFixtures;
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...actualStateThreads,
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

rs.mock(import("../../state/use-atom-command"), () => ({
  ...actualStateUseAtomCommand,
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
    return state.commandResult;
  }) as never,
}));

rs.mock(import("../../assets/assetUrls"), () => ({
  ...actualAssetsAssetUrls,
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";

import { act, render as renderUi } from "../../../test/render";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";
import * as actualT3toolsClientRuntimeStateThreadWorkflows from "@t3tools/client-runtime/state/thread-workflows" with {
  rstest: "importActual",
};
import * as actualStateEntities from "../../state/entities" with { rstest: "importActual" };
import * as actualStateEnvironments from "../../state/environments" with { rstest: "importActual" };
import * as actualStateQuery from "../../state/query" with { rstest: "importActual" };
import * as t3toolsClientRuntimeStateThreads from "@t3tools/client-runtime/state/threads" with {
  rstest: "importActual",
};
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as effectOption from "effect/Option" with { rstest: "importActual" };
import * as testFixtures from "../../test-fixtures" with { rstest: "importActual" };
import * as actualStateThreads from "../../state/threads" with { rstest: "importActual" };
import * as actualStateUseAtomCommand from "../../state/use-atom-command" with {
  rstest: "importActual",
};
import * as actualAssetsAssetUrls from "../../assets/assetUrls" with { rstest: "importActual" };
import { within } from "@testing-library/dom";

function setup() {
  state.workflow = null;
  state.commandResult = undefined;
  state.commandCalls = 0;
}

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

it("does not re-render while assistant text streams into the thread", async () => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  };
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(state.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(state.threadState, thread("Hello")));
  await act(() => registry.set(state.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(state.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  setup();
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue({ ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(state.commandCalls).toBe(0);

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(state.commandCalls).toBe(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeAttached();
});

it("shows a queued code fragment with its first line's indentation", async () => {
  setup();
  const fragment = "  retries: 3\n  timeout: 30";
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: false,
    queuedRuns: [
      {
        run: { id: RunId.make("run:indented"), userMessageId: "message:indented" },
        text: fragment,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  };
  await using _screen = await renderQueue();

  const bubble = page.getByText("retries: 3", { exact: false });
  await expect.element(bubble).toBeVisible();
  expect(within(document.body).getByText("retries: 3", { exact: false }).textContent).toBe(
    fragment,
  );
});
