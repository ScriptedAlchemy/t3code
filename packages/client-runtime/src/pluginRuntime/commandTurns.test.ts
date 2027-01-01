import { describe, expect, it } from "@rstest/core";
import {
  EnvironmentId,
  MessageId,
  PlanId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2PlanArtifact } from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentThreadShell } from "../state/models.ts";
import type { PluginTurn } from "./commandRules.ts";
import {
  activeProposedPlan,
  commandProposedPlan,
  panelTurnRefusal,
  startPluginTurn,
} from "./commandTurns.ts";

const thread = {
  environmentId: EnvironmentId.make("env"),
  id: ThreadId.make("source"),
  projectId: ProjectId.make("project"),
  title: "Source thread",
  branch: "feature",
  worktreePath: "/work/feature",
  runtimeMode: "auto-accept-edits",
  interactionMode: "plan",
} as const;
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };

const turn = (overrides: Partial<PluginTurn> = {}): PluginTurn => ({
  text: "Build it",
  interactionMode: null,
  implementsPlanId: null,
  newThreadTitle: null,
  ...overrides,
});

/** Server commands that record what they were asked; nothing is sent. */
function run(
  value: PluginTurn,
  outcomes: { readonly create?: boolean; readonly start?: boolean } = {},
) {
  const calls: Array<readonly [string, unknown]> = [];
  const answer = (ok: boolean | undefined) =>
    Promise.resolve(
      ok === false
        ? ({ _tag: "Failure", cause: undefined } as never)
        : ({ _tag: "Success", value: undefined } as never),
    );
  const started = startPluginTurn({
    turn: value,
    thread,
    modelSelection,
    newThreadId: () => ThreadId.make("new"),
    newMessageId: () => MessageId.make("message"),
    now: () => "2026-12-31T00:00:00.000Z",
    create: (request) => (calls.push(["create", request]), answer(outcomes.create)),
    startTurn: (request) => (calls.push(["startTurn", request]), answer(outcomes.start)),
    remove: (request) => (calls.push(["remove", request]), answer(true)),
  });
  return { started, calls };
}

const message = { messageId: "message", role: "user", text: "Build it", attachments: [] };

describe("plugin command turns", () => {
  it("implements this thread's plan on this thread, naming the plan as this thread's", async () => {
    const { started, calls } = run(turn({ implementsPlanId: "plan-1" }));
    expect(await started).toBe("source");
    expect(calls).toEqual([
      [
        "startTurn",
        {
          environmentId: "env",
          input: {
            threadId: "source",
            message,
            modelSelection,
            runtimeMode: "auto-accept-edits",
            interactionMode: "plan",
            createdAt: "2026-12-31T00:00:00.000Z",
            sourceProposedPlan: { threadId: "source", planId: "plan-1" },
          },
        },
      ],
    ]);
  });

  it("opens a new thread in the same checkout, and its turn still names the source's plan", async () => {
    const { started, calls } = run(
      turn({ implementsPlanId: "plan-1", newThreadTitle: "", interactionMode: "default" }),
    );
    expect(await started).toBe("new");
    expect(calls).toEqual([
      [
        "create",
        {
          environmentId: "env",
          input: {
            threadId: "new",
            projectId: "project",
            title: "Source thread",
            modelSelection,
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            branch: "feature",
            worktreePath: "/work/feature",
            createdAt: "2026-12-31T00:00:00.000Z",
          },
        },
      ],
      [
        "startTurn",
        {
          environmentId: "env",
          input: {
            threadId: "new",
            message,
            titleSeed: "Source thread",
            modelSelection,
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            createdAt: "2026-12-31T00:00:00.000Z",
            sourceProposedPlan: { threadId: "source", planId: "plan-1" },
          },
        },
      ],
    ]);
  });

  it("removes a new thread whose turn was refused, and starts nothing it could not create", async () => {
    const refused = run(turn({ newThreadTitle: "Elsewhere" }), { start: false });
    expect(await refused.started).toBeNull();
    expect(refused.calls.map(([name]) => name)).toEqual(["create", "startTurn", "remove"]);
    expect(refused.calls[2]![1]).toEqual({
      environmentId: "env",
      input: { threadId: "new", onlyIfUnused: true },
    });
    const uncreated = run(turn({ newThreadTitle: "Elsewhere" }), { create: false });
    expect(await uncreated.started).toBeNull();
    expect(uncreated.calls.map(([name]) => name)).toEqual(["create"]);
  });

  it("offers the newest run's active plan, and none while the thread works", () => {
    const plan = (id: string, runId: string, status: "active" | "completed") =>
      ({
        id: PlanId.make(id),
        threadId: ThreadId.make("source"),
        runId: RunId.make(runId),
        nodeId: "node",
        status,
        kind: "proposed_plan",
        markdown: `# Plan ${id}\n\nSteps`,
      }) as unknown as OrchestrationV2PlanArtifact;
    const runs = [
      { id: "run-1", ordinal: 1 },
      { id: "run-2", ordinal: 2 },
    ];
    const latest = activeProposedPlan({
      runs,
      plans: [plan("b", "run-2", "active"), plan("a", "run-1", "active")],
    });
    expect(latest?.id).toBe("b");
    expect(
      activeProposedPlan({
        runs,
        plans: [plan("a", "run-1", "active"), plan("b", "run-2", "completed")],
      }),
    ).toBeNull();
    expect(commandProposedPlan(latest, true)).toEqual({
      id: "b",
      title: "Plan b",
      markdown: "# Plan b\n\nSteps",
    });
    expect(commandProposedPlan(latest, false)).toBeNull();
  });
});

it("lets a panel start a turn only on an idle thread the user may change", () => {
  const idle = { runtime: null, hasPendingApprovals: false, hasPendingUserInput: false };
  const reason = (...input: Parameters<typeof panelTurnRefusal>) =>
    panelTurnRefusal(...input)?.reason;
  expect(reason(idle, true)).toBeUndefined();
  expect(reason(idle, false)).toBe("permission-denied");
  expect(reason(null, true)).toBe("unavailable");
  expect(reason({ ...idle, hasPendingApprovals: true }, true)).toBe("busy");
  expect(reason({ ...idle, hasPendingUserInput: true }, true)).toBe("busy");
  const runtime = { status: "running" } as NonNullable<EnvironmentThreadShell["runtime"]>;
  expect(reason({ ...idle, runtime }, true)).toBe("busy");
});
