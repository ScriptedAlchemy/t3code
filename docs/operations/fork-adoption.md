# Export a fork project for TraceDecay review

Use this offline command to prepare one `t3-project-adoption-v1` capture. It does not upgrade a profile, import a database, or switch any callers. Keep the original store authoritative.

## Check the source

1. Verify the build that wrote the database from its deployment records. Use one of these exact source revisions:
   - `9f2b4fa64bfb7222973145fb1f636056766c34d0` for the stock fork.
   - `f43faaadad01125a4b1466add2f7025c2d688ef9` for the later fork with the combined feature ledger.
   - `831d177bb14e742d355c10727a2d9efe43c54286` for Nightly `0.1.17-nightly.20261223.407`.
   - `3f551820a0e6bf1a2b34ab8f96241fccff5fa32b` for Nightly `0.1.17-nightly.20261224.431`.
   - `54831c7a768c46c92e1764487b6fb6be0c63f62f` for Nightly `0.1.17-nightly.20261224.441`.
   - `f5756dadd589deab5ee6422b9b7ecea91de496c6` and `c21c66557f50829c4da1bfc79f03c32a365c880f` for the December 23 fork builds.
2. Stop writes on the source. Obtain a consistent, closed SQLite backup in a private directory. Use a standalone file, not the live profile or the main file from a running WAL database. Never discard journals to make the check pass.
3. Confirm the original environment and project IDs from trusted source records. SQLite alone cannot attest to the build, environment, or freshness. Pick a separate target environment with the same project ID. Preserve the original thread, message, run, and tool item IDs there. Names and checkout paths do not establish identity.
4. Assign a positive export revision greater than any you have approved for this source. Reserve a new `.json` path outside both profiles. The output directory must be private and support hard links.

## Capture the project

Run from a T3 checkout with the pinned Node runtime and installed dependencies. Use the verified values from the source and target.

```sh
node apps/server/scripts/export-fork-adoption.ts \
  --source-commit "$SOURCE_COMMIT" --database "$OFFLINE_BACKUP" \
  --source-environment "$SOURCE_ENVIRONMENT" --project "$PROJECT_ID" \
  --target-environment "$TARGET_ENVIRONMENT" --revision "$REVISION" \
  --output "$PRIVATE_DIR/project.json"
```

Keep the JSON receipt from stdout in a separate trusted channel with the source commit and backup identity. The receipt is the converter's `attestation` argument. It binds the exact UTF-8 bytes by SHA-256 and counts facts, history, commands, deliveries, views, and summaries. Do not reformat the file or add a newline.

Treat the raw capture as sensitive. It contains saved facts, surviving history and reasons, command receipts, and the source's historical content digests, even for forgotten facts. It excludes summary prose, delivery excerpts, and transcript bodies. Do not attach it to a ticket or send it to a model.

The command compares the ordered migration IDs and names and the full non-SQLite schema against the selected build. The December 23 and 24 builds require both the core and federation ledgers. Nightly 441 also requires federation migration 158, which the earlier builds refuse. These builds accept the exact fresh schema and the upgrade variant that predates the JSON check on the slash command index. The command rejects the pilot ledger, partial histories and other schema changes. It never runs migrations. Do not edit receipts or try another build ID to bypass a refusal. A capture over 64 MiB or a single row over 256 KiB fails as a unit. Keep the capture intact. The converter also checks the size of each decision with its history and each summary before storage.

A curator can retire several facts in favor of the same existing fact. The exporter checks the final curator event, the reviewed facts and the replacement ID before accepting a one-way link. An ordinary replacement still needs a reciprocal link.

References to deleted threads are kept. The fork keeps a deleted thread's identity but purges its messages and tool items, so the capture still names evidence that no longer exists in the source. Expect those citations to have no canonical evidence during review. A missing message or tool item in a live thread is refused, as is a summary whose child summary is gone.

If capture stops before you receive the receipt, do not approve the file. Retry against the same closed backup with a new output path. Publication never overwrites a file. A hard stop can leave a private `.fork-adoption-*` staging directory. Treat it as sensitive too.

## Review before any switch

1. Use TraceDecay's [offline converter and separate maintenance command](https://github.com/ScriptedAlchemy/tracedecay/blob/master/plugin/t3/ADOPTION.md). Use the TraceDecay checkout with the v2 maintenance remote and v42 or later reader for large projects. Run `node plugin/t3/src/adoption/operatorCommand.ts convert project.json review < trusted-receipt.json` from that checkout, with the exact captured bytes and a new output directory. Compare `review.fork` with the receipt. Verify the source is still current. The raw digest is not the clean approval digest.
2. Review `loss` and `mutationReceipts` in `review/reconciliation.json` alongside `review/adoption.json`. Check feedback, verdicts, supersession, tombstones, and ordered message and tool ranges against the source. The converter strips forgotten content digests. It does not migrate command replay, delivery receipts, views, queues, or indexes. Resolve captured commands with `resolveForkCommand` against the approved digest. Keep replay on the predecessor.
3. On a separate destination, approve and apply the reviewed artifact through maintenance. Verify lineage against canonical evidence after restart. Review the identity handoff separately before enabling the ordinary reader. Stop on missing evidence, changed bytes, conflicting revisions, or unexplained losses.
4. Keep one writer, indexer, and scheduler per capability. Do not start a second implementation to fill in an unavailable reader. If validation fails, leave callers on the original host. For an applied artifact, follow TraceDecay's retraction and rollback procedure. Never swap the databases or downgrade a migrated store in place.
