// tla/mobile-side-question.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** Puts `first` ahead of `second`, unless `first` is empty or already ends with it. */
export function joinDraftText(first: string, second: string): string {
  if (second.length === 0) return first;
  if (first.length === 0) return second;
  if (first === second || first.endsWith(`\n\n${second}`)) return first;
  return `${first}\n\n${second}`;
}

/** The drafts to save: every message that has not settled goes ahead of what its composer holds. */
export function draftsWithUnsentAhead<Draft, Message extends { readonly draftKey: string }>(
  drafts: Record<string, Draft>,
  unsent: ReadonlySet<Message>,
  putAhead: (draft: Draft | undefined, message: Message) => Draft,
): Record<string, Draft> {
  if (unsent.size === 0) return drafts;
  const next = { ...drafts };
  // Newest first, because each goes on top of the one before.
  for (const message of [...unsent].reverse())
    next[message.draftKey] = putAhead(next[message.draftKey], message);
  return next;
}

export function forgetUnsent<Message extends { readonly draftKey: string }>(
  unsent: Set<Message>,
  ownsDraft: (draftKey: string) => boolean,
): void {
  for (const message of unsent) if (ownsDraft(message.draftKey)) unsent.delete(message);
}

/**
 * Splits the drafts of the account that signs out from the rest. A message still being sent goes
 * with its account, and its send no longer puts it back in the composer.
 */
export function takeSignedOutDrafts<Draft, Message extends { readonly draftKey: string }>(input: {
  readonly drafts: Record<string, Draft>;
  readonly unsent: Set<Message>;
  readonly saved: Record<string, Draft> | undefined;
  readonly belongs: (draftKey: string, draft: Draft) => boolean;
  readonly putAhead: (draft: Draft | undefined, message: Message) => Draft;
}): { readonly remaining: Record<string, Draft>; readonly saved: Record<string, Draft> } {
  const current = draftsWithUnsentAhead(input.drafts, input.unsent, input.putAhead);
  const remaining = { ...input.drafts };
  const saved: Record<string, Draft> = { ...input.saved };
  for (const [key, draft] of Object.entries(current)) {
    if (!input.belongs(key, draft)) continue;
    saved[key] = draft;
    delete remaining[key];
    forgetUnsent(input.unsent, (draftKey) => draftKey === key);
  }
  return { remaining, saved };
}

/** Settles one send. True when the message goes back in its composer. */
export function restoresUnsent<Message>(
  unsent: Set<Message>,
  message: Message,
  sent: boolean,
): boolean {
  // Signing out keeps it with that account, and removing the server drops it.
  return unsent.delete(message) && !sent;
}

/**
 * The stored ids a repeated send reuses. An unanswered turn with the same content comes first, so
 * the server is asked about it instead of getting it twice. A fork that has since started belongs
 * to a send that arrived, and is forgotten.
 */
export function reusableSideChatAttempt<Attempt extends { readonly messageId?: unknown }>(
  readTurn: () => Attempt | null,
  readFork: () => Attempt | null,
  forkStarted: (fork: Attempt) => boolean,
): { readonly attempt: Attempt | null; readonly forgetFork: boolean } {
  const turn = readTurn();
  if (turn?.messageId !== undefined) return { attempt: turn, forgetFork: false };
  const fork = readFork();
  if (fork === null || !forkStarted(fork)) return { attempt: fork, forgetFork: false };
  return { attempt: null, forgetFork: true };
}
