import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { makeMobileThreadPolicyRecoveryStore } from "./thread-policy-recovery-storage";

function memoryFile() {
  let contents: string | null = null;
  return async () => ({
    read: async () => contents,
    write: async (value: string) => {
      contents = value;
    },
  });
}

const request = (environmentId: string, commandId: string) => ({
  scope: {
    environmentId: EnvironmentId.make(environmentId),
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread"),
  },
  commandId: CommandId.make(commandId),
  expectedBindingRevision: 1,
  selection: {
    kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
    configVersion: 1,
    config: {},
  },
});

describe("mobileThreadPolicyRecoveryStore", () => {
  it.effect("reads the exact pending rebind after a reload", () =>
    Effect.gen(function* () {
      const open = memoryFile();
      const mobileThreadPolicyRecoveryStore = makeMobileThreadPolicyRecoveryStore(open);
      const stored = request("remote", "command-1");
      yield* mobileThreadPolicyRecoveryStore.update(() => [stored]);
      const reloaded = makeMobileThreadPolicyRecoveryStore(open);
      const entries = yield* reloaded.update((current) => current);
      expect(entries).toEqual([stored]);
    }),
  );

  it.effect("clears only the removed environment's rebinds", () =>
    Effect.gen(function* () {
      const open = memoryFile();
      const mobileThreadPolicyRecoveryStore = makeMobileThreadPolicyRecoveryStore(open);
      const retained = request("other", "command-2");
      yield* mobileThreadPolicyRecoveryStore.update(() => [
        request("remote", "command-1"),
        retained,
      ]);
      yield* mobileThreadPolicyRecoveryStore.clearEnvironment(EnvironmentId.make("remote"));
      const entries = yield* mobileThreadPolicyRecoveryStore.update((current) => current);
      expect(entries).toEqual([retained]);
    }),
  );
});
