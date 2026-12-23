import type { MessageId } from "@t3tools/contracts";
import type { SideMessageReceipt } from "../features/threads/startSideChatTurn";
import type { settleSentSideMessage } from "./use-composer-drafts";

// A second screen shares in-flight reads, but can check again after an unanswered one.
const RETRY_DELAYS_MS = [1_200, 4_000];
const lookups = new Map<
  string,
  {
    readers: number;
    edited: boolean;
    discard: () => void;
    controller: AbortController;
    result: Promise<SideMessageReceipt>;
  }
>();

/** Keep only the outstanding read alive when editing retires the question. */
export function discardAfterSideMessageLookup(draftKey: string, messageId: MessageId) {
  const lookup = lookups.get(JSON.stringify([draftKey, messageId]));
  if (!lookup) return;
  lookup.edited = true;
  void lookup.result.then((arrived) => {
    if (arrived === false) lookup.discard();
  });
}

export function watchSideMessage(
  draftKey: string,
  messageId: MessageId,
  read: (controller: AbortController) => Promise<SideMessageReceipt>,
  discard: () => void,
  settle: typeof settleSentSideMessage,
) {
  const key = JSON.stringify([draftKey, messageId]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current = true;
  let release: (() => void) | undefined;
  const check = (index: number) => {
    const controller = new AbortController();
    const lookup = lookups.get(key) ?? {
      readers: 0,
      edited: false,
      discard,
      controller,
      result: read(controller),
    };
    lookups.set(key, lookup);
    lookup.readers++;
    release = () => {
      if (--lookup.readers === 0) {
        if (lookups.get(key) === lookup) lookups.delete(key);
        if (!lookup.edited) lookup.controller.abort();
      }
    };
    void lookup.result.then((arrived) => {
      if (!current) return;
      release?.();
      release = undefined;
      settle(
        draftKey,
        messageId,
        typeof arrived === "string" ? false : arrived,
        undefined,
        arrived === false ? discard : undefined,
      );
      const delay = RETRY_DELAYS_MS[index];
      if (arrived === null && delay !== undefined)
        timer = setTimeout(() => check(index + 1), delay);
    });
  };
  check(0);
  return () => {
    current = false;
    clearTimeout(timer);
    release?.();
  };
}
