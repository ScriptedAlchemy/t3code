import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const files = vi.hoisted(() => new Map<string, string>());

vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;
    constructor(...parts: Array<string | Directory>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
  }
  class File {
    readonly uri: string;
    constructor(source: Directory | string, name?: string) {
      this.uri = typeof source === "string" ? source : `${source.uri}/${name ?? ""}`;
    }
    get exists() {
      return files.has(this.uri);
    }
    get parentDirectory() {
      return new Directory(this.uri.slice(0, this.uri.lastIndexOf("/")));
    }
    get name() {
      return this.uri.slice(this.uri.lastIndexOf("/") + 1);
    }
    async text() {
      return files.get(this.uri) ?? "";
    }
    create() {}
    async write(contents: string) {
      files.set(this.uri, contents);
    }
    moveSync(destination: File) {
      const contents = files.get(this.uri);
      files.delete(this.uri);
      if (contents !== undefined) files.set(destination.uri, contents);
    }
    delete() {
      files.delete(this.uri);
    }
  }
  return { File, Paths: { document: new Directory("file:///documents") } };
});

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
      files.clear();
      const { mobileThreadPolicyRecoveryStore } = yield* Effect.promise(
        () => import("./thread-policy-recovery-storage"),
      );
      const stored = request("remote", "command-1");
      yield* mobileThreadPolicyRecoveryStore.update(() => [stored]);
      vi.resetModules();
      const { mobileThreadPolicyRecoveryStore: reloaded } = yield* Effect.promise(
        () => import("./thread-policy-recovery-storage"),
      );
      const entries = yield* reloaded.update((current) => current);
      expect(entries).toEqual([stored]);
    }),
  );

  it.effect("clears only the removed environment's rebinds", () =>
    Effect.gen(function* () {
      files.clear();
      const { mobileThreadPolicyRecoveryStore } = yield* Effect.promise(
        () => import("./thread-policy-recovery-storage"),
      );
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
