import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

/** Plugins may wake a thread this often before anything else has to happen there. */
export const PLUGIN_WAKE_LIMIT = 32;

type WakeMessage = Pick<OrchestrationV2ConversationMessage, "notification">;

export const isPluginWake = (message: WakeMessage) =>
  message.notification?.source.kind === "plugin";

/** What makes two wakes the same one. The second is not saved, whatever it says. */
export const pluginWakeIdentity = (
  pluginId: string,
  wake: { readonly threadId: string; readonly key: string; readonly text: string },
): readonly [string, string, string] => [pluginId, wake.threadId, wake.key];

/** Every try of a saved wake sends the same command, so a crash after the send adds no second one. */
export const pluginWakeCommand = (effect: { readonly id: string; readonly attemptCount: number }) =>
  effect.id;

/** Oldest first. A wake a person asked for starts a new row, as any other message does. */
export function pluginWakesInARow(messages: ReadonlyArray<WakeMessage>): number {
  const last = messages.findLastIndex(({ notification }) => {
    const source = notification?.source;
    return source?.kind !== "plugin" || source.requestedByPerson === true;
  });
  return messages.length - 1 - last;
}

/** What a wake finds in its thread. Read under the thread's lock, so it stays true until the send. */
export interface PluginWakeThread {
  /** In the plugin's project, and not archived, deleted, moved away or a subagent's. */
  readonly open: boolean;
  /** A run that will start by itself, and so see what the plugin saved. */
  readonly queued: boolean;
  /** An earlier wake is held in the queue. Another one would only wait behind it. */
  readonly wakeHeld: boolean;
  /** When the thread's last run was stopped, or null. */
  readonly stoppedAt: number | null;
  readonly wakesInARow: number;
}

export function pluginWakeRefusal(
  thread: PluginWakeThread,
  wake: { readonly requestedAt: number; readonly byPerson: boolean },
): "closed" | "queued" | "stopped" | "limit" | undefined {
  if (!thread.open) return "closed";
  if (thread.queued) return "queued";
  // A person may start a stopped thread again, but a Stop they pressed afterwards still counts.
  if (thread.stoppedAt !== null && (!wake.byPerson || thread.stoppedAt > wake.requestedAt))
    return "stopped";
  if (wake.byPerson) return undefined;
  if (thread.wakeHeld) return "queued";
  return thread.wakesInARow >= PLUGIN_WAKE_LIMIT ? "limit" : undefined;
}
