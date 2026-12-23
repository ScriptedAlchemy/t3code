import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";

const state = rs.hoisted(() => ({ allowed: true, toggle: rs.fn(), run: rs.fn() }));
rs.mock(import("../../state/session"), () => ({
  ...actualStateSession,
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
rs.mock(import("@effect/atom-react"), () => ({
  ...actualEffectAtomReact,
  useAtomValue: (() => state.allowed) as never,
}));
rs.mock(import("@tanstack/react-router"), () => ({
  ...actualTanstackReactRouter,
  useNavigate: () => rs.fn(),
}));
rs.mock(import("../../state/use-atom-command"), () => {
  const { serverEnvironment } = stateServer;
  return {
    ...actualStateUseAtomCommand,
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
rs.mock(import("../../state/query"), () => ({
  ...actualStateQuery,
  useEnvironmentQuery: (() => ({ data: { tasks: [task] }, error: null })) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import * as actualStateSession from "../../state/session" with { rstest: "importActual" };
import * as actualEffectAtomReact from "@effect/atom-react" with { rstest: "importActual" };
import * as actualTanstackReactRouter from "@tanstack/react-router" with { rstest: "importActual" };
import * as stateServer from "../../state/server" with { rstest: "importActual" };
import * as actualStateUseAtomCommand from "../../state/use-atom-command" with {
  rstest: "importActual",
};
import * as actualStateQuery from "../../state/query" with { rstest: "importActual" };
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  state.allowed = true;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return { renderPanel, byLabel, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});
