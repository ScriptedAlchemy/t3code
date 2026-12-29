# Archive saved facts from an old fork database

T3 Code no longer shows the project facts that earlier fork builds saved. This offline command copies one project's facts and their history into a `t3-project-adoption-v1` JSON file you can read and keep. It does not upgrade a profile or change the source.

Nothing imports this file. TraceDecay [removed its converter](https://github.com/ScriptedAlchemy/tracedecay/commit/112f7066ca5bb432eae697f75b2b5981e8be0ad2), and its plugin does not open fork databases. Keep the original database as the authoritative copy.

## Check the source

1. Verify the build that wrote the database from its deployment records. Use one of these exact source revisions:
   - `9f2b4fa64bfb7222973145fb1f636056766c34d0` for the stock fork.
   - `f43faaadad01125a4b1466add2f7025c2d688ef9` for the later fork with the combined feature ledger.
   - `831d177bb14e742d355c10727a2d9efe43c54286` for Nightly `0.1.17-nightly.20261223.407`.
   - `3f551820a0e6bf1a2b34ab8f96241fccff5fa32b` for Nightly `0.1.17-nightly.20261224.431`.
   - `54831c7a768c46c92e1764487b6fb6be0c63f62f` for Nightly `0.1.17-nightly.20261224.441`.
   - `218dd4e7601df09ce3a5373b0ea5a4f182aab2ef` for Nightly `0.1.17-nightly.20261225.457`.
   - `f5756dadd589deab5ee6422b9b7ecea91de496c6` and `c21c66557f50829c4da1bfc79f03c32a365c880f` for the December 23 fork builds.
2. Stop writes on the source. Obtain a consistent, closed SQLite backup in a private directory. Use a standalone file, not the live profile or the main file from a running WAL database. Never discard journals to make the check pass. A database that a later build has migrated is refused, so use a backup from before that upgrade.
3. Confirm the original environment and project IDs from trusted source records. SQLite alone cannot attest to the build, environment, or freshness. Names and checkout paths do not establish identity.
4. Choose a label for `--target-environment` that differs from the source environment ID, and a positive `--revision` greater than any earlier export of this source. The command requires both but only records them in the receipt. Reserve a new `.json` path outside the source profile. The output directory must be private and support hard links.

## Get the exporter

The exporter, its tests and the schemas it understands are frozen at [Nightly .606](https://github.com/ScriptedAlchemy/t3code/tree/093cc2f4fb470b228206ee0513c698bf51bb7a31/apps/server/scripts). Use that release even if your current T3 installation is newer. The release supplies the tool. The build that wrote the backup determines `SOURCE_COMMIT`.

From a checkout of the fork, use Node 26.15.1 and pnpm 12.26.0 to unpack the release into a separate directory. Install dependencies before bringing the private backup to the machine.

```sh
git fetch origin tag v0.1.19-nightly.20261229.606
exporter_dir="$(mktemp -d)"
git archive 093cc2f4fb470b228206ee0513c698bf51bb7a31 | tar -xf - -C "$exporter_dir"
cd "$exporter_dir"
pnpm --filter 't3...' install --frozen-lockfile --ignore-scripts
node apps/server/scripts/export-fork-adoption.ts --help
```

## Capture the project

Stay in the exporter directory. Use absolute paths to the closed backup and private output directory outside the exporter directory.

```sh
node apps/server/scripts/export-fork-adoption.ts \
  --source-commit "$SOURCE_COMMIT" --database "$OFFLINE_BACKUP" \
  --source-environment "$SOURCE_ENVIRONMENT" --project "$PROJECT_ID" \
  --target-environment "$TARGET_ENVIRONMENT" --revision "$REVISION" \
  --output "$PRIVATE_DIR/project.json"
```

Keep the JSON receipt from stdout in a separate trusted channel with the source commit and backup identity. The receipt binds the exact UTF-8 bytes by SHA-256 and counts facts, history, commands, deliveries, views, and summaries. Do not reformat the file or add a newline.

Treat the raw capture as sensitive. It contains saved facts, surviving history and reasons, command receipts, and the source's historical content digests, even for forgotten facts. It excludes summary prose, delivery excerpts, and transcript bodies. Do not attach it to a ticket or send it to a model.

The command compares the ordered migration IDs and names and the full non-SQLite schema against the selected build. The December 23–25 builds require both the core and federation ledgers. Nightly 441 requires federation migration 158. Nightly 457 requires migration 159 and the agent requests table created at server startup. These builds accept the exact fresh schema and the upgrade variant that predates the JSON check on the slash command index. The command rejects the pilot ledger, partial histories and other schema changes. It never runs migrations. Do not edit receipts or try another build ID to bypass a refusal. A capture over 64 MiB or a single row over 256 KiB fails as a unit. Do not split the source to get around a limit.

A curator can retire several facts in favor of the same existing fact. The exporter checks the final curator event, the reviewed facts and the replacement ID before accepting a one-way link. An ordinary replacement still needs a reciprocal link.

References to deleted threads are kept. The fork keeps a deleted thread's identity but purges its messages and tool items, so the capture still names evidence that no longer exists in the source. Those citations cannot be checked against the original text. A missing message or tool item in a live thread is refused, as is a summary whose child summary is gone.

If capture stops before you receive the receipt, do not trust the file. Retry against the same closed backup with a new output path. Publication never overwrites a file. A hard stop can leave a private `.fork-adoption-*` staging directory. Treat it as sensitive too.

## Check and keep the archive

1. Compare the file's SHA-256 with `sha256` in the receipt, using `shasum -a 256 "$PRIVATE_DIR/project.json"`. Compare the length of each array in the file with `counts`. Discard the capture if either differs.
2. Read the facts in `facts` and their changes in `history`. Entries with status `forgotten` have no content. Do not try to recover it.
3. Store the capture and its receipt privately and separately. Keep the closed backup too, because the capture leaves out summary prose, delivery excerpts, and transcripts.
4. To use an old fact again, review it and save it as a new fact in the [TraceDecay plugin](../user/composer.md#project-memory). The new fact does not carry over the old ID, history, or citations. Do not write the capture into a T3 Code or TraceDecay database.
