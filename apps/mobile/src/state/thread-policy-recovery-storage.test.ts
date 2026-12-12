import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeFileThreadPolicyRecoveryStore } from "./thread-policy-recovery-storage-file";

const memoryFile = () => {
  let contents: string | null = null;
  return {
    read: async () => contents,
    write: async (value: string) => {
      contents = value;
    },
  };
};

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

describe("file-backed thread policy recovery store", () => {
  it.effect("reads the exact pending rebind after a reload", () =>
    Effect.gen(function* () {
      const file = memoryFile();
      const stored = request("remote", "command-1");
      yield* makeFileThreadPolicyRecoveryStore(file).update(() => [stored]);
      const reloaded = makeFileThreadPolicyRecoveryStore(file);
      const entries = yield* reloaded.update((current) => current);
      expect(entries).toEqual([stored]);
    }),
  );

  it.effect("clears only the removed environment's rebinds", () =>
    Effect.gen(function* () {
      const store = makeFileThreadPolicyRecoveryStore(memoryFile());
      const retained = request("other", "command-2");
      yield* store.update(() => [request("remote", "command-1"), retained]);
      yield* store.clearEnvironment(EnvironmentId.make("remote"));
      const entries = yield* store.update((current) => current);
      expect(entries).toEqual([retained]);
    }),
  );

  it.effect("reports a failed write instead of dropping the pending rebind", () =>
    Effect.gen(function* () {
      const store = makeFileThreadPolicyRecoveryStore({
        read: async () => null,
        write: async () => {
          throw new Error("disk full");
        },
      });
      const failure = yield* store.update(() => [request("remote", "command-1")]).pipe(Effect.flip);
      expect(failure._tag).toBe("ThreadPolicyRecoveryStorageError");
    }),
  );
});
