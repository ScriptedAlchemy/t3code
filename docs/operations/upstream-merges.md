# Merging upstream

This fork takes changes from `pingdotgg/t3code` in steps. Each step merges a prefix of upstream's history, so Git's record of what is merged always matches what was reconciled. [What this fork changes](./fork-differences.md) lists the differences to keep. Never merge the tip and leave files for later, and never use `-s ours` or `-X theirs`.

Never remove a feature that upstream ships, even when a plugin does the same. Keep upstream's version as the default and let an enabled plugin take over. Only code that this fork added may be removed. Check each file against `upstream/main` first.

## Pick a step

Review upstream weekly and sooner for urgent fixes. If there are new commits, start with the first 400 or the tip if fewer are available. Reduce the batch if the conflicts are hard to review. After landing a step, check the remaining backlog again.

Run this from the fork with `upstream` pointing to `pingdotgg/t3code`.

```sh
git fetch origin main && git fetch upstream main
base=$(git merge-base origin/main upstream/main)
commit=$(git rev-list --first-parent --reverse "$base..upstream/main" | sed -n '1,400p' | tail -n 1)
if [ -n "$commit" ]; then
  echo "Candidate $commit"
  git merge-tree --write-tree --name-only --no-messages origin/main "$commit" | tail -n +2 | sort -u
else
  echo "Already caught up"
fi
```

About 80 conflicts is a reviewable step. Merge one step before starting the next: a later step needs the merge base the earlier one sets.

## Merge

1. Branch from `origin/main`, then run `git merge --no-commit --no-ff <commit>`.
2. Run `node scripts/merge-upstream-tests.ts --apply`. It converts upstream's Vitest changes to Rstest, including calls that merged cleanly into converted files, and lists what needs a person. After fixing the listed lines in a file, run `node scripts/convert-upstream-test.ts <file>` to print it with the rest converted.
3. Run `node scripts/merge-upstream-translations.ts`, then `pnpm run i18n:generate` in each app that had conflicts. The script keeps keys from both sides and `generate` removes the unused ones.
4. Resolve the rest with `git checkout --conflict=diff3 -- <file>`. Compare each side with the base and keep both intents. When the fork moved the code, port upstream's change to its new home.
5. Renumber migrations as described below.
6. Install dependencies, then type check. This also finds Vitest calls the script cannot trace, such as `.element()` on a locator a helper returns. It does not find an Effect returned from `beforeAll`: `effect-rstest` ignores it, so run it with `Effect.runPromise`.
7. Run every test file the merge changed, and rerun failures alone before calling them load. A package without its own `rstack.config.ts` needs `-c ../../rstack.config.ts`, or its tests miss their setup files. Some conflicts compile: in the first step, a rule for confirming steers and a lazy import failed only in tests.

Land the pull request with a merge commit. Squashing or rebasing drops upstream's commits from the history, and the next step then repeats every conflict.

## Migrations

The two ledgers differ from migration 68. Released ids never change, so an upstream migration gets the next free fork id.

1. Rename each new file under `Migrations/` to the next id, and add it to `MigrationPrograms.ts` and `migrationEntries`.
2. Append the same ids, in upstream's order, to `upstreamMigrationTargets`. This is how a database written by an upstream build keeps its receipts. Upstream sometimes skips an id, and the mapping assumes there are no gaps, so handle a skipped id explicitly.
3. Copy upstream's additions to `LONG_MIGRATION_IDS` using the fork ids.
4. Extend `upstreamHistory` and the upgrade cases in `reconcileV2PreviewMigration.test.ts`. They build a database under upstream's ids, upgrade it, and require the schema of a new database, unchanged rows and the original receipt dates.
5. Search upstream's diff for bare numbers. Tests and comments that name a migration by id merge cleanly and then point at a different migration.

A database from an upstream build newer than the last merged step is refused without being changed.

### Rehearse the upgrade and rollback

Use a consistent SQLite backup of `statev2.sqlite` from each affected release. Keep the backup untouched and run the candidate against a separate copy in an isolated data directory. Record the migration receipts and compare thread and run IDs, message payloads and their links before and after the upgrade. Reopen the upgraded copy and confirm that no migration repeats.

For rollback, restore the pre-upgrade backup into a fresh directory and reopen it with the previous build. Keep the upgraded copy separate, including its WAL and shared-memory files. A restore loses writes made since the backup, so drain active runs before taking the final backup for a rollout.

## Check what merged cleanly

A file without conflicts can still be wrong. Look at these every time:

- `.github/`: this fork publishes nightly only, so take no stable release triggers.
- Code both sides fixed separately, such as the service launcher's backup checks. Keep one check for each failure.
- Callers of functions the fork gave extra parameters, such as the plugin skills argument.
- Reads that upstream narrows. Its callers are updated to match, but the fork's are not. In the third step the turn start context began leaving out completed runs, and the fork's context restarts and plugin session transitions would have stopped without an error.
- Cases and sections upstream adds beside a fork fallback. Git keeps both and the new one wins: in the fourth step, upstream's `dynamic_tool` and `web_search` cases replaced the tool evidence the fork hands to the next provider with bare references. The fork's evidence tests caught it.
- Code upstream moves out of a file the fork changed. The move merges cleanly and leaves the fork's part behind. In the fourth step this was the thread id that `closeRightPanel` passes, and the popup origin policy that ran before a preview page opens.
- A deletion upstream calls dead code. The fork can still use it: in the fifth step, `createThread` and a replay transcript had to come back, and the environment the fork builds for provider processes was no longer passed to the ACP spawn.
- A stored value upstream stops writing because its own code never changes it. The fifth step's handoff events leave out the summary text, but the fork adds plugin receipts to it, so the text is left out only when it is unchanged.
- A stored value upstream moves to another place. In the sixth step a thread's `updatedAt` stopped being written to its payload and lives only in the column. The fork's raw readers, such as plugin evidence, then see an old date unless they overlay the column.
- A service that starts writing when it is built. The sixth step's event store records its run at startup, so a fork test or command that builds it before the migrations run now fails.
- A package root upstream removes. The seventh step dropped the `@t3tools/contracts` barrel, but hosts share it with released plugins under that name, so it stays for the share tables and lint bans it elsewhere. Plugin builds map contract subpaths to that share (`contractsSharing.ts`); without the mapping each plugin bundles its own schemas. The mapping reads that root, so re-export every new contracts subpath there; `featureShares.test.ts` fails until you do.
- An import path upstream picks for a declaration the fork moved. When a later merge or sync brings in root imports or a wrong subpath, run `node scripts/migrate-contracts-imports.ts <files>`, then format and type check.
- A cleanup upstream adds that trusts a store the fork replaced. In the eighth step, restoring a stash began deleting uploads that no saved draft names, but the fork saves drafts as separate versions, so the check would have missed them.
- A component upstream splits up. The eighth step replaced the provider card with a list and a detail page. The fork's plugin connections and unavailable-plugin state had to be added to the new parts.
- Something upstream sends in place of the prompt. In the ninth step a grouped slash command can run without the prepared prompt, so the fork must leave plugin context out of that turn. Otherwise it is recorded as sent and never arrives.
- A version check that assumes stable releases. The ninth step's installer compared plain `X.Y.Z` versions, but the fork publishes only nightlies of one `X.Y.Z`.
- A field upstream adds to an object that the fork rebuilds. In the tenth step a linked sender gained the name of the receiving machine. The fork copies that object field by field in two places and formats the note itself, so the name would have been dropped without an error.
- A list of build entries. The tenth step rebundles the Windows server from three named entries and stops when the build holds a module they do not reach. A new server entry in the fork must be added there too.

To find such losses, list the lines the fork added since the merge base that are in neither the base nor the merged file. Explain each one, in clean and conflicted files alike.

## Port upstream build changes

Review changes to upstream’s Vite+ configs alongside each package’s scripts. Carry new entries,
externals, build flags and copy steps into the corresponding Rsbuild or Rslib config. Keep the
Node executable settings in the server’s Rslib config and CLI build script. Port task
dependencies to the consuming package’s pnpm script and update the build order model when that
graph changes. Port diagnostic and formatting changes to the standalone Oxlint and Oxfmt configs
and staged commands to Rstack. Avoid a merge driver that silently accepts either side. The
upstream config may introduce a new runtime dependency even when the package manifest merges
cleanly.
