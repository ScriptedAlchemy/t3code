// codeSearchChoice.tla.ts model-checks these functions, so this file must import nothing at runtime.
/** The plugin that a change removed as the code search choice. Only the user can pick another. */
export function clearedCodeSearch(before: string | undefined, after: string | undefined) {
  return after === undefined ? before : undefined;
}

/**
 * Plugins that lose what the user allowed them: those arriving or leaving, and those whose new
 * files come from another source.
 */
export function changedPlugins(
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
  replaced: ReadonlySet<string>,
): ReadonlySet<string> {
  return before.symmetricDifference(after).union(replaced);
}

/** Whether new files from `to` replace the plugin from `from` rather than update it. */
export function replacesSource(from: string | undefined, to: string | undefined) {
  return from !== to;
}

/** Only an enabled plugin that answers the capability's queries can be chosen for it. */
export function mayChooseIntelligence(enabled: boolean | undefined, supports: boolean) {
  return enabled === true && supports;
}

/** A change that succeeded, with the notice that it cleared the choice. */
export function succeededWith<A>(
  value: A,
  notice: string | undefined,
): { readonly value: A; readonly notice?: string } {
  return notice ? { value, notice } : { value };
}

/** The problem a failed change reports, which also says when it cleared the choice. */
export function failedWith(problem: string, notice: string | undefined) {
  return notice ? `${problem} ${notice}` : problem;
}
