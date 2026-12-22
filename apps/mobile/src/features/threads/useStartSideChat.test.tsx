import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type CommandInput = {
  readonly input: {
    readonly threadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly interactionMode: ProviderInteractionMode;
  };
};

// Like the server: a fork copies its parent's stored mode, and a turn runs in the thread's stored
// mode whatever mode its own message names.
const server = vi.hoisted(() => ({
  parentMode: "default" as ProviderInteractionMode,
  refusesModeChange: false,
  sideChats: new Map<string, { runtimeMode: string; interactionMode: ProviderInteractionMode }>(),
  runs: [] as ProviderInteractionMode[],
}));

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0,
  getItem: () => null,
  setItem: () => undefined,
  deleteItemAsync: () => Promise.resolve(),
}));
const alert = vi.hoisted(() => vi.fn());
vi.mock("../../components/ui/Dialog", () => ({ alert }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => crypto.randomUUID() }));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: Atom.make(new Map()) }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    forkSideChat: "fork",
    delete: "delete",
    setRuntimeMode: "setRuntimeMode",
    setInteractionMode: "setInteractionMode",
    startTurn: "startTurn",
  },
  environmentThreadShells: {
    threadShellAtom: ({ threadId }: { readonly threadId: ThreadId }) =>
      Atom.make(() => server.sideChats.get(threadId) ?? null),
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: string) =>
    async ({ input }: CommandInput): Promise<AtomCommandResult<unknown, unknown>> => {
      const sideChat = server.sideChats.get(input.threadId);
      if (command === "fork") {
        server.sideChats.set(input.targetThreadId, {
          runtimeMode: "full-access",
          interactionMode: server.parentMode,
        });
      } else if (command === "delete") {
        server.sideChats.delete(input.threadId);
      } else if (command === "setInteractionMode") {
        if (server.refusesModeChange) {
          return AsyncResult.failure(Cause.fail(new Error("Mode change refused.")));
        }
        sideChat!.interactionMode = input.interactionMode;
      } else if (command === "startTurn") {
        server.runs.push(sideChat!.interactionMode);
      }
      return AsyncResult.success(undefined);
    },
}));
vi.mock("../agent-awareness/remoteRegistration", () => ({
  armAgentAwarenessLiveActivityForLocalWork: () => undefined,
}));
vi.mock("./threadForkNavigation", () => ({ waitForThreadShell: () => Promise.resolve(true) }));
const openLinkedThread = vi.hoisted(() => vi.fn());
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => openLinkedThread }));

const { useStartSideChat } = await import("./useStartSideChat");

it.each([
  { shown: "plan", parentMode: "default", refusesModeChange: false },
  { shown: "default", parentMode: "plan", refusesModeChange: false },
  { shown: "plan", parentMode: "default", refusesModeChange: true },
] as const)(
  "runs a side chat only in the composer's mode ($shown over $parentMode, refused: $refusesModeChange)",
  async ({ shown, parentMode, refusesModeChange }) => {
    Object.assign(server, { parentMode, refusesModeChange, runs: [] });
    server.sideChats.clear();
    alert.mockClear();
    openLinkedThread.mockClear();
    let start: ReturnType<typeof useStartSideChat> | undefined;
    function Probe() {
      const startSideChat = useStartSideChat();
      useLayoutEffect(() => {
        start = startSideChat;
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    const started = await start!(
      { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("parent") },
      { text: "Why this approach?", attachments: [], titleSeed: "Why this approach?" },
      {
        runtimeMode: "full-access",
        interactionMode: shown,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      },
    );
    act(() => root.unmount());

    expect(started).toBe(!refusesModeChange);
    expect(server.runs).toEqual(refusesModeChange ? [] : [shown]);
    expect(server.sideChats.size).toBe(refusesModeChange ? 0 : 1);
    expect(openLinkedThread).toHaveBeenCalledTimes(refusesModeChange ? 0 : 1);
    expect(alert.mock.calls).toEqual(
      refusesModeChange ? [["Side chat not started", "Mode change refused."]] : [],
    );
  },
);
