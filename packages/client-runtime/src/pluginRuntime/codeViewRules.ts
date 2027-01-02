// TLA-ts models check these functions, so this file imports nothing at runtime.

/** One plugin read a pull request code view may be offered. */
export interface CodeViewOperation {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
  readonly localId: string;
  readonly version: string;
  readonly scope: "project" | "thread";
  readonly access: "read";
}

/** What of a code view's data decides which page may hold it and what that page may call. */
export interface CodeViewData {
  readonly props: {
    readonly environmentId: string;
    readonly headOid: string | null;
    readonly commitOid: string | null;
  };
  readonly featureContext: { readonly operations: ReadonlyArray<CodeViewOperation> } | null;
  readonly canQueryProjectCode: boolean;
}

/**
 * Whether a read a plugin declares is offered to a code view. A review linked to a thread offers
 * every plugin's thread and project reads, as its layout's own feature client already reaches them.
 * A review linked to none has no thread to read in and offers only the project reads of the plugin
 * that contributed the view.
 */
export function offersCodeViewRead(input: {
  readonly linked: boolean;
  /** Whether the read belongs to the plugin that contributed the view. */
  readonly own: boolean;
  readonly scope: string;
  readonly access: string;
}): boolean {
  if (input.access !== "read") return false;
  if (input.linked) return input.scope === "thread" || input.scope === "project";
  return input.scope === "project" && input.own;
}

/**
 * Whether `next` is the review the page was mounted over. An answer still on its way was read at the
 * mounted head, so data of another head, commit or environment needs a new page, never an update.
 */
export function sameCodeViewReview(mounted: CodeViewData, next: CodeViewData): boolean {
  return (
    mounted.props.environmentId === next.props.environmentId &&
    mounted.props.headOid === next.props.headOid &&
    mounted.props.commitOid === next.props.commitOid
  );
}

/** Whether the data the host holds now offers `operation`. A read withdrawn since the mount is not. */
export function codeViewOffers(data: CodeViewData, operation: CodeViewOperation): boolean {
  return (
    data.featureContext?.operations.some(
      (entry) =>
        entry.pluginId === operation.pluginId &&
        entry.releaseId === operation.releaseId &&
        entry.hostApiVersion === operation.hostApiVersion &&
        entry.localId === operation.localId &&
        entry.version === operation.version &&
        entry.scope === operation.scope,
    ) === true
  );
}

/** A thread the client knows that links the review's pull request. */
export interface LinkingThread {
  readonly id: string;
  readonly environmentId: string;
  readonly projectId: string | null;
  /** Its link says this thread opened the pull request. */
  readonly opened: boolean;
  /** When the thread last changed, in milliseconds. */
  readonly activeAt: number;
}

/**
 * The thread a review is linked to, among threads that link its pull request. Only a thread of the
 * review's environment and project counts. The reader's entry thread wins, then the one resolved
 * before, so it never moves under them; then the thread that opened it, else the latest active.
 */
export function resolveLinkedThread(input: {
  readonly environmentId: string;
  readonly projectId: string;
  /** The thread the reader opened the review from, if any. */
  readonly opener: string | null;
  /** The thread resolved for this review before, if any. */
  readonly prior: string | null;
  readonly threads: ReadonlyArray<LinkingThread>;
}): string | null {
  const own = input.threads.filter(
    (thread) =>
      thread.environmentId === input.environmentId && thread.projectId === input.projectId,
  );
  for (const kept of [input.opener, input.prior])
    if (kept !== null && own.some((thread) => thread.id === kept)) return kept;
  let best: LinkingThread | null = null;
  for (const thread of own) {
    if (
      best === null ||
      (thread.opened !== best.opened
        ? thread.opened
        : thread.activeAt !== best.activeAt
          ? thread.activeAt > best.activeAt
          : thread.id < best.id)
    )
      best = thread;
  }
  return best?.id ?? null;
}

/**
 * A code view's data as a runtime page reads it that predates titles, descriptions, reads without a
 * thread and the view's own feature client: what a phone mounted before it could send those. Such
 * a page refuses a mount that carries any of them.
 */
export function olderPageCodeView<Props extends object>(data: {
  readonly props: Props & { readonly title?: unknown; readonly description?: unknown };
  readonly canQueryProjectCode: boolean;
}) {
  const { title: _title, description: _description, ...props } = data.props;
  return { props, featureContext: null, canQueryProjectCode: data.canQueryProjectCode };
}

/**
 * Whether a page's refusal of its mount is answered by mounting it again as an older page reads
 * it. Only once per host, and only for a page that has been sent its mount and has not mounted: a
 * page that refuses the older form too, or fails later, has failed.
 */
export function retriesAsOlderPage(input: {
  readonly reason: string;
  readonly sentMount: boolean;
  readonly mounted: boolean;
  readonly older: boolean;
}): boolean {
  return input.reason === "incompatible" && input.sentMount && !input.mounted && !input.older;
}
