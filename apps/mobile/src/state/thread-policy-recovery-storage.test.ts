import { expect, it } from "effect-rstest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
import * as Effect from "effect/Effect";

import { makeMobileThreadPolicyRecoveryStore } from "./thread-policy-recovery-storage";

it.effect("retains the exact reset across reloads until its own environment is removed", () =>
  Effect.gen(function* () {
    let contents: string | null = null;
    const open = async () => ({
      read: async () => contents,
      write: async (value: string) => {
        contents = value;
      },
    });
    const reset = (id: string) => ({
      scope: {
        environmentId: EnvironmentId.make(id),
        projectId: ProjectId.make("project"),
        threadId: ThreadId.make("thread"),
      },
      commandId: CommandId.make("reset-" + id),
      expectedBindingRevision: 3,
      selection: { kind: BUILTIN_CHAT_POLICY_BINDING.kind, configVersion: 1, config: {} },
    });
    const keep = reset("paired");
    const removed = reset("removed");
    yield* makeMobileThreadPolicyRecoveryStore(open).update(() => [keep, removed]);
    const reloaded = makeMobileThreadPolicyRecoveryStore(open);
    expect(yield* reloaded.update((stored) => stored)).toEqual([keep, removed]);
    yield* reloaded.clearEnvironment(removed.scope.environmentId);
    expect(yield* makeMobileThreadPolicyRecoveryStore(open).update((stored) => stored)).toEqual([
      keep,
    ]);
  }),
);
