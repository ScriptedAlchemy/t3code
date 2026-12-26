import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

import { useThreadActions } from "./useThreadActions";
import { threadEnvironment } from "../state/threads";
import { toastManager } from "../components/ui/toast";
import { useThreadUndoNotice } from "./showThreadUndoNotice";
import { announce } from "../lib/announce";
import * as actualGtReact from "gt-react" with { rstest: "importActual" };
import * as actualStateSession from "../state/session" with { rstest: "importActual" };
import * as actualStateEntities from "../state/entities" with { rstest: "importActual" };

const commands = rs.hoisted(() => ({
  pin: rs.fn(),
  unpin: rs.fn(),
  archive: rs.fn(),
  unarchive: rs.fn(),
  delete: rs.fn(),
  settle: rs.fn(),
  unsettle: rs.fn(),
  snooze: rs.fn(),
  unsnooze: rs.fn(),
  reorderActive: rs.fn(),
}));
const router = rs.hoisted(() => {
  const listeners = new Set<(event: { action: { type: string } }) => void>();
  return {
    navigate: rs.fn(async () => {}),
    state: { location: { href: "/" }, matches: [{ params: {} as Record<string, string> }] },
    history: {
      listeners,
      subscribe: (listener: (event: { action: { type: string } }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
});
rs.mock("gt-react", () => {
  const gt = actualGtReact;
  return { ...gt, useMessages: () => gt.mSource };
});
rs.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => rs.fn() }));
rs.mock("../state/session", () => ({
  ...actualStateSession,
  readEnvironmentScope: () => true,
}));
rs.mock("react", () => ({
  ...rs.requireActual<typeof import("react")>("react"),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
rs.mock("@tanstack/react-router", () => ({ useRouter: () => router }));
rs.mock("./useSettings", () => ({ useClientSettings: () => false }));
rs.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => {
    router.state.location.href = "/draft/project";
  },
}));
rs.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => rs.fn() }));
rs.mock("../lib/composerDraftUploads", () => ({ releaseComposerDraftUploads: rs.fn() }));
rs.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => rs.fn() }));
rs.mock("../uiStateStore", () => ({ useUiStateStore: () => rs.fn() }));
rs.mock("../lib/announce", () => ({ announce: rs.fn(), cancelAnnouncement: rs.fn() }));
rs.mock("../lib/archivedThreadsState", () => ({
  refreshArchivedThreadsForEnvironment: rs.fn(),
  readArchivedThreadShell: () => null,
  readArchivedThreadShells: () => [],
  readArchivedProject: () => null,
  readArchivedProjects: () => [],
}));
const threadShell = rs.hoisted(() => ({
  title: "Thread",
  pinOrderKey: "a0" as string | null,
  pinnedAt: null as string | null,
  activeOrderKey: null as string | null,
  unsettledAt: null as string | null,
  snoozedUntil: null as string | null,
  projectId: "project",
  environmentId: "undo-env",
  session: null,
}));
// Archived rows have no loaded shell, so deleting one takes the unresolved path.
const shellLoaded = rs.hoisted(() => ({ current: true }));
const waitForThreadShell = rs.hoisted(() => rs.fn(async (_ref: unknown) => true));
rs.mock("../state/entities", () => ({
  ...actualStateEntities,
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: () => (shellLoaded.current ? threadShell : null),
  waitForThreadShell,
}));
rs.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    switch (command) {
      case threadEnvironment.pin:
        return commands.pin;
      case threadEnvironment.unpin:
        return commands.unpin;
      case threadEnvironment.archive:
        return commands.archive;
      case threadEnvironment.unarchive:
        return commands.unarchive;
      case threadEnvironment.delete:
        return commands.delete;
      case threadEnvironment.settle:
        return commands.settle;
      case threadEnvironment.unsettle:
        return commands.unsettle;
      case threadEnvironment.snooze:
        return commands.snooze;
      case threadEnvironment.unsnooze:
        return commands.unsnooze;
      case threadEnvironment.reorderActive:
        return commands.reorderActive;
      default:
        return rs.fn();
    }
  },
}));

const target = {
  environmentId: EnvironmentId.make("undo-env"),
  threadId: ThreadId.make("thread"),
};
function currentUndo() {
  const notice = useThreadUndoNotice.getState().notice;
  expect(notice).not.toBeNull();
  return notice!.undo;
}

beforeEach(() => {
  rs.useFakeTimers();
  for (const command of Object.values(commands)) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  router.navigate.mockClear();
  router.state.location.href = "/";
  router.state.matches[0]!.params = {};
  threadShell.pinOrderKey = "a0";
  threadShell.pinnedAt = null;
  threadShell.activeOrderKey = null;
  threadShell.unsettledAt = null;
  threadShell.snoozedUntil = null;
  shellLoaded.current = true;
});
afterEach(() => {
  rs.runAllTimers();
  rs.useRealTimers();
  rs.restoreAllMocks();
});

describe("unpin Undo", () => {
  it("restores the original snooze after restoring the pin", async () => {
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = "2030-01-01T09:00:00.000Z";
    await useThreadActions().unpinThread(target);
    rs.mocked(announce).mockClear();
    await currentUndo()();
    expect(announce).not.toHaveBeenCalledWith("Pinned 1 thread");
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: threadShell.snoozedUntil },
    });
    expect(commands.pin.mock.invocationCallOrder[0]).toBeLessThan(
      commands.snooze.mock.invocationCallOrder[0]!,
    );
  });
});

describe("archive Undo", () => {
  it.each([{ name: "returns to the thread when archiving left it", leaves: false }])(
    "unarchives and $name",
    async ({ leaves }) => {
      const add = rs.spyOn(toastManager, "add").mockReturnValue("toast");
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      const actions = useThreadActions();
      await actions.archiveThread(target);
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
      expect(add).not.toHaveBeenCalled();
      // The unarchive reply arrives before the shell stream lists the thread again.
      let listThread!: () => void;
      waitForThreadShell.mockReturnValueOnce(
        new Promise((resolve) => {
          listThread = () => resolve(true);
        }),
      );
      const undone = currentUndo()();
      await rs.advanceTimersByTimeAsync(0);
      expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      expect(router.navigate).not.toHaveBeenCalled();
      if (leaves) router.state.location.href = "/settings";
      listThread();
      await undone;
      if (leaves) {
        expect(router.navigate).not.toHaveBeenCalled();
      } else {
        expect(router.navigate).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "/$environmentId/$threadId",
            params: { environmentId: target.environmentId, threadId: target.threadId },
          }),
        );
      }
    },
  );
});

describe("archive navigation", () => {
  it.each([{ type: "REPLACE", destination: "/", expected: "/draft/project" }])(
    "ends at $expected after a $type to $destination while archiving",
    async (route) => {
      router.state.location.href = "/undo-env/thread";
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      let finishArchive!: () => void;
      commands.archive.mockReturnValue(
        new Promise((resolve) => {
          finishArchive = () => resolve({ _tag: "Success", value: undefined });
        }),
      );
      const archived = useThreadActions().archiveThread(target);
      router.state.location.href = route.destination;
      for (const listener of router.history.listeners) listener({ action: { type: route.type } });
      finishArchive();
      expect((await archived)._tag).toBe("Success");
      expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived" });
      expect(router.state.location.href).toBe(route.expected);
    },
  );
});

describe("delete navigation", () => {
  it.each([{ type: "REPLACE", by: "the app's missing-thread redirect", fallsBack: true }])(
    "falls back: $fallsBack after $by while deleting",
    async ({ type, fallsBack }) => {
      router.state.matches[0]!.params = {
        environmentId: target.environmentId,
        threadId: target.threadId,
      };
      commands.delete.mockImplementation(async () => {
        for (const listener of router.history.listeners) listener({ action: { type } });
        return { _tag: "Success", value: undefined };
      });
      expect((await useThreadActions().deleteThread(target))._tag).toBe("Success");
      expect(router.navigate).toHaveBeenCalledTimes(fallsBack ? 1 : 0);
      expect(router.history.listeners.size).toBe(0);
    },
  );
});

describe("settle and snooze Undo", () => {
  it("re-pins and re-snoozes a thread that settling had cleared", async () => {
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = snoozedUntil;
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
  });

  // regression: #12972 the sidebar undo notice must reverse a snooze
  it("wakes the thread from the snooze notice", async () => {
    const add = rs.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.snoozeThread(target, "2100-01-01T00:00:00.000Z");
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  });
});

describe("Undo of a snooze that replaced an earlier wake time", () => {
  const earlierWake = "2100-01-08T00:00:00.000Z";
  const newWake = "2100-01-01T00:00:00.000Z";

  it("restores it, and wakes the selected thread that had none", async () => {
    const awake = { ...target, threadId: ThreadId.make("awake") };
    const { snoozeThread } = useThreadActions();
    threadShell.snoozedUntil = earlierWake;
    await snoozeThread(target, newWake);
    threadShell.snoozedUntil = null;
    await snoozeThread(awake, newWake);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 2 });

    commands.snooze.mockClear();
    await currentUndo()();
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil: earlierWake },
    });
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: awake.environmentId,
      input: { threadId: awake.threadId, reason: "user" },
    });
  });

  it("wakes the thread when the server says the earlier time has passed", async () => {
    const add = rs.spyOn(toastManager, "add").mockReturnValue("toast");
    threadShell.snoozedUntil = earlierWake;
    await useThreadActions().snoozeThread(target, newWake);
    commands.snooze.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new Error(`Thread thread snooze wake time ${earlierWake} is not in the future.`),
        ),
      ),
    );
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
    expect(add).not.toHaveBeenCalled();
  });
});
