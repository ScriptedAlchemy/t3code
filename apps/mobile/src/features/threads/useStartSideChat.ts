import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  runAtomCommand,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { makeUnconfirmedSideChatForks } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as SecureStore from "expo-secure-store";
import { useMessages, msg, useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import {
  startSavedSideChat,
  type SideChatMessage,
  type SideChatSettings,
} from "./startSideChatTurn";
import type { SideMessageAttempt } from "../../state/sent-side-messages";
import { sideChatHasMessage } from "./sideChatMessages";
import { waitForThreadShell } from "./threadForkNavigation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
// Secure store keys allow only letters, digits, ".", "-" and "_".
const secureKey = (key: string) => key.replace(/[^\w.-]/g, "_");
const unconfirmedForks = makeUnconfirmedSideChatForks(() => ({
  getItem: (key) => SecureStore.getItem(secureKey(key), deviceOnly),
  setItem: (key, value) => SecureStore.setItem(secureKey(key), value, deviceOnly),
  removeItem: (key) => SecureStore.deleteItemAsync(secureKey(key), deviceOnly),
}));

const readShell = (source: ScopedThreadRef, threadId: ThreadId) =>
  appAtomRegistry.get(
    environmentThreadShells.threadShellAtom(scopeThreadRef(source.environmentId, threadId)),
  );

// Take over an unconfirmed fork left by a version that saved only the fork.
export function reusableSideChat(source: ScopedThreadRef) {
  const fork = unconfirmedForks.readReusable(source, (id) => readShell(source, id));
  if (fork) unconfirmedForks.write(source, null);
  return fork;
}

export function discardUnusedSideChat({ environmentId, threadId }: ScopedThreadRef) {
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.delete,
    { environmentId, input: { threadId, onlyIfUnused: true } },
    { reportFailure: false, label: threadEnvironment.delete.label },
  );
}

/**
 * Forks `source` at its latest stable point into a side chat, sends `message` there, and opens
 * it like any linked thread. Resolves false when the side chat did not start. `settings` are
 * what the parent's composer would send, which its thread gets only on its next send.
 */
export function useStartSideChat() {
  const m = useMessages();
  const gt = useGT();
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });

  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, { reportFailure: false });
  const setInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const openLinkedThread = useOpenLinkedThread();

  const alertFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    Dialog.alert(gt`Side chat not started`, errorDisplayMessage(error, m) ?? fallback);
  };

  return async (
    source: ScopedThreadRef,
    message: SideChatMessage,
    settings: SideChatSettings,
    attempt: SideMessageAttempt,
  ): Promise<boolean> => {
    const failed = await startSavedSideChat({
      source,
      message,
      settings,
      attempt,
      title: m(msg("Side chat")),
      forkSideChat,
      setRuntimeMode,
      setInteractionMode,
      startTurn,
      discard: (threadId) =>
        discardUnusedSideChat({ environmentId: source.environmentId, threadId }),
      hasMessage: () => sideChatHasMessage(source, attempt.ids),
      loadSideChat: async (id) =>
        (await waitForThreadShell(scopeThreadRef(source.environmentId, id)))
          ? readShell(source, id)
          : null,
    });
    if (failed) {
      if (failed.step === "unavailable") {
        Dialog.alert(gt`Side chat not started`, gt`Could not start a side chat.`);
        return false;
      }
      const fallback = {
        fork: gt`Could not start a side chat.`,
        permissions: gt`Could not set the side chat's permission mode.`,
        mode: gt`Could not start a side chat.`,
        message: gt`Could not send the side chat message.`,
      };
      alertFailure(failed.result, fallback[failed.step]);
      return false;
    }
    const { targetThreadId } = attempt.ids;
    const sideChat = readShell(source, targetThreadId);
    if (!sideChat) return true;
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: source.environmentId,
      threadTitle: message.titleSeed || sideChat.title,
      projectTitle:
        appAtomRegistry.get(environmentServerConfigsAtom).get(source.environmentId)?.environment
          .label ?? "T3 Code",
    });
    openLinkedThread({ environmentId: source.environmentId, threadId: targetThreadId });
    return true;
  };
}
