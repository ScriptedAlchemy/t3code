import { assert, it } from "effect-rstest";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import {
  activate,
  create,
  createProject,
  layerRuntime,
  route,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as Orchestrator from "./Orchestrator.ts";

const deferred = {
  type: "defer_start",
  workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
} as const;

it.effect.each(["retries", "gives up"] as const)(
  "no plugin child exists under a parent whose worktree setup can fail, when the user %s",
  (choice) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // Only "create" and "steer" ask for child work; "plain" starts none.
      yield* activate((input) =>
        input.command.text === "plain"
          ? {
              type: "augment",
              plan: { state: { count: 0 }, events: [], intents: [], jobs: [], result: null },
            }
          : route(
              { ...input, command: { ...input.command, text: "create" } },
              undefined,
              "initial",
            ),
      );
      yield* createProject();
      const { initialMessage: _initialMessage, ...thread } = create("setup-retry");
      const { threadId } = thread;
      yield* orchestrator.dispatch(thread);
      const children = orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ subagents }) => subagents.length));
      const refused = (command: OrchestrationV2Command) =>
        orchestrator.dispatch(command).pipe(
          Effect.flip,
          Effect.map((error) => assert.strictEqual(error._tag, "ThreadPolicyRefusal")),
        );
      // Child work on the message that starts the setup.
      yield* refused({ ...send(threadId, "setup-retry:source", "create"), dispatchMode: deferred });
      assert.strictEqual(yield* children, 0);

      // Child work steered into a parent that is still being set up.
      yield* orchestrator.dispatch({
        ...send(threadId, "setup-retry:plain", "plain"),
        dispatchMode: deferred,
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.strictEqual(run.status, "preparing");
      const prepared = (type: "fail" | "retry", key: string) =>
        orchestrator.dispatch({
          type: `prepared-run.${type}`,
          commandId: CommandId.make(`setup-retry:${key}`),
          threadId,
          runId: run.id,
          ...(type === "fail"
            ? {
                failure: {
                  class: "unknown",
                  message: "The worktree could not be created.",
                  code: null,
                  retryable: true,
                },
              }
            : {}),
        } as OrchestrationV2Command);
      yield* refused({
        ...send(threadId, "setup-retry:steer", "steer"),
        dispatchMode: { type: "steer_active", targetRunId: run.id },
      });
      yield* prepared("fail", "fail");
      assert.strictEqual(yield* children, 0);
      if (choice === "retries") {
        yield* prepared("retry", "retry");
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
          "preparing",
        );
      }
      assert.strictEqual(yield* children, 0);
    }).pipe(Effect.provide(layerRuntime("setup-retry")), Effect.scoped),
);
