import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createComposerController, type ComposerSnapshot, type UiPlugin } from "./ui.ts";
import {
  createUiCommandRuntime,
  type UiCommandContext,
  type UiCommandInvocation,
} from "./uiCommands.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease } from "./uiRelease.ts";

const scope = {
  environmentId: EnvironmentId.make("environment-a"),
  projectId: ProjectId.make("project-a"),
  threadId: ThreadId.make("thread-a"),
};
const draft: ComposerSnapshot = {
  ...scope,
  draftKey: "draft-a",
  revision: 0,
  text: "original",
  attachmentCount: 0,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
};
const release: UiPluginRelease = {
  format: 1,
  pluginId: "example/commands",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    {
      kind: "command",
      localId: "insert",
      order: 0,
      title: "Insert reference",
      scope: "composer",
      shortcut: { code: "KeyI", shift: true, alt: true },
    },
  ],
  artifacts: { web: { entry: "/commands/mf-manifest.json", expose: "./ui" } },
};

function setup(execute: (invocation: UiCommandInvocation) => void | Promise<void>) {
  const append = vi.fn(() => true);
  const composer = createComposerController(draft, {
    appendText: append,
    replaceText: () => true,
    requestSubmit: () => true,
  });
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const module = {
    uiPlugin: {
      ...release,
      providedServices: [],
      target: "web",
      contributions: [{ kind: "command", localId: "insert", execute }],
    } satisfies UiPlugin,
  };
  const remove = registry.register(release, module);
  let context: UiCommandContext = { scope, composer: composer.controller };
  const listeners = new Set<() => void>();
  const source = {
    getSnapshot: () => context,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const runtime = createUiCommandRuntime(registry, source);
  const command = registry.getSnapshot().commands[0]!;
  return {
    append,
    composer,
    registry,
    runtime,
    source,
    command,
    remove,
    execute: () => runtime.execute(command.id, command.instanceId),
    changeScope: () => {
      context = { scope: { ...scope, environmentId: EnvironmentId.make("other") } };
      for (const listener of listeners) listener();
    },
    [Symbol.dispose]: () => {
      runtime.dispose();
      registry.dispose();
      composer.dispose();
    },
  };
}

describe("federated UI commands", () => {
  it("coalesces repeated invocation and revokes captured actions when the callback finishes", async () => {
    const started = Promise.withResolvers<UiCommandInvocation>();
    const finish = Promise.withResolvers<void>();
    using test = setup(async (invocation) => {
      started.resolve(invocation);
      await finish.promise;
      invocation.actions!.appendText("once");
    });
    const first = test.execute();
    const invocation = await started.promise;
    expect(test.execute()).toBe(first);
    expect(test.runtime.getSnapshot()[0]).toMatchObject({ available: true, running: true });
    finish.resolve();
    expect(await first).toBe("completed");
    expect(test.append.mock.calls).toEqual([["once", undefined]]);
    expect(invocation.actions!.appendText("late")).toBe(false);
    expect(invocation.signal.aborted).toBe(true);
    expect(invocation.idempotencyKey).toMatch(/^[a-f0-9-]{36}$/);
  });

  it("shares one pending invocation and availability across toolbar and palette runtimes", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const run = vi.fn(async () => {
      started.resolve();
      await finish.promise;
    });
    using test = setup(run);
    const palette = createUiCommandRuntime(test.registry, test.source);
    using _palette = { [Symbol.dispose]: palette.dispose };
    const pending = test.execute();
    await started.promise;
    expect(palette.execute(test.command.id, test.command.instanceId)).toBe(pending);
    expect(palette.getSnapshot()[0]).toMatchObject({ available: true, running: true });
    finish.resolve();
    expect(await pending).toBe("completed");
    expect(run).toHaveBeenCalledTimes(1);
    expect(palette.getSnapshot()[0]?.running).toBe(false);
    test.composer.publish({ ...draft, revision: 1, canEdit: false });
    expect(test.runtime.getSnapshot()[0]?.available).toBe(false);
    expect(palette.getSnapshot()[0]?.available).toBe(false);
  });

  it("does not republish unrelated command consumers when an idle view lifetime changes", () => {
    using test = setup(() => {});
    const view = createUiCommandRuntime(test.registry, test.source);
    const changed = vi.fn();
    const unsubscribe = test.runtime.subscribe(changed);
    expect(view.getSnapshot()[0]?.available).toBe(true);
    view.dispose();
    expect(view.getSnapshot()[0]?.available).toBe(false);
    view.resume();
    expect(view.getSnapshot()[0]?.available).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    unsubscribe();
    view.dispose();
  });

  it("accepts its own edit while revoking subsequent edits after the draft advances", async () => {
    using test = setup(({ actions }) => {
      expect(actions!.appendText("accepted")).toBe(true);
      expect(actions!.appendText("second mutation")).toBe(false);
    });
    test.append.mockImplementation(() => {
      test.composer.publish({ ...draft, revision: 1, text: "accepted" });
      return true;
    });
    expect(await test.execute()).toBe("completed");
    expect(test.append.mock.calls).toEqual([["accepted", undefined]]);
  });

  it.each(["revision", "scope", "unload", "dispose"] as const)(
    "cancels pending work after %s changes and rejects its late edit",
    async (change) => {
      const started = Promise.withResolvers<UiCommandInvocation>();
      const finish = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      using test = setup(async (invocation) => {
        started.resolve(invocation);
        await finish.promise;
        invocation.actions!.appendText("obsolete");
        completed.resolve();
      });
      const pending = test.execute();
      const invocation = await started.promise;
      if (change === "revision") test.composer.publish({ ...draft, revision: 1, text: "newer" });
      else if (change === "scope") test.changeScope();
      else if (change === "unload") test.remove();
      else test.runtime.dispose();
      expect(await pending).toBe("changed");
      expect(invocation.signal.aborted).toBe(true);
      finish.resolve();
      await completed.promise;
      expect(test.append).not.toHaveBeenCalled();
    },
  );

  it("keeps unavailable commands out of every entry point and does not revive removed registrations", async () => {
    const run = vi.fn();
    using test = setup(run);
    test.composer.publish({ ...draft, revision: 1, canEdit: false });
    expect(test.runtime.getSnapshot()[0]?.available).toBe(false);
    expect(await test.execute()).toBe("unavailable");
    test.remove();
    test.registry.register(release, {
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [{ localId: "insert", kind: "command", execute: run }],
      },
    });
    expect(await test.execute()).toBe("unavailable");
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects shortcut conflicts before activation in either input order", () => {
    const other = { ...release, pluginId: "example/other" };
    const failures = [release, other].map((first) => {
      try {
        createComposerUiRegistry({
          format: 1,
          plugins: [first, first === release ? other : release].map((selected) => ({
            enabled: true,
            release: selected,
          })),
        });
        return "accepted";
      } catch (error) {
        return String(error);
      }
    });
    expect(failures[0]).toContain("declare the same shortcut");
    expect(failures[1]).toBe(failures[0]);
  });
});
