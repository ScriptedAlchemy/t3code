# Context handoffs

Portable provider handoffs select saved history within a context budget. Selected user and assistant
messages retain their complete text and roles; activity is attributed as context. These transfers do
not reconstruct native provider session state, tool state, approvals, or attachments.

T3 Code writes no conversation summaries of its own. An installed plugin can offer summaries through
a context contributor that declares `handoffSummary`, and one may stand in for older items, also for
a provider that is new to the thread. Delivery tries offers by covered items per byte, accepting one
only when more history items arrive with it than without it, counting verbatim and summarized items
alike. The six newest messages are never traded away. The host names the plugin and the cited range
in the text. It asks only when some history does not fit. A plugin that is enabled but not running,
fails, runs out of time, or cites an item it was not given never stops the handoff: history arrives
as it would without the plugin, and the receipt says that its summary is missing. The receipt also
names a plugin whose summary was left out because it did not fit.

Plugins answer one after another, and `collect` runs after them, so a source can change after its
plugin answered. The transaction that admits the prompt checks the sources of every plugin summary
again and leaves a changed one out. It compares sources, not text, because a plugin may word the
same summary differently on each call. It also ignores what the host writes on the turn's own thread
to start the turn: provider session, provider thread, handoff and transfer records, and the lifecycle
of the run that starts. Counting them would make every summary drawn from that thread stale. Messages
and any other run's state still count, so an edit or a rollback leaves the summary out.
Only reads made through the host can be checked, so a plugin that keeps erased text in its own
memory can still offer it.

Within a provider handoff payload, selected evidence is stored in `history.messages`. The
`summaryText` field carries a compact coverage and recovery receipt, which also appears in the
handoff activity item. It does not repeat the selected message or tool-output bodies. Delivery reads
the intact evidence from `history`, preserving the same selection and context budget. The receipt
names the plugin whose summary a delivery used.

Reading every tool row of a long thread costs gigabytes, so a handoff reads only the newest rows of
each tool type, enough to fill the 64,000-byte ceiling. It lists the rows it left unread by ID in
`omittedItemIds`. Upstream stores a run and an ordinal for them instead (`omittedRuns`), which is
still read. The IDs are needed here: a plugin summary covers items by ID, and a context restart is
refused while any item is unaccounted for.

Fork merge-back and side-chat fallback text use `compactText` for compact item descriptions. Its
240-character prefix is a property of those fallback descriptions, not the provider handoff history
budget. Omitted history remains discoverable through the handoff's thread and item references.

Provider handoffs use either the full eligible app history or the delta since that provider last
participated. Fork merge-back handoffs summarize eligible delta items from the child.

A context restart replaces a large native conversation with a fresh one seeded by the same
`full_thread_summary` recovery handoff that a failed resume uses (`ContextRestart.ts` holds the
rule, `ProviderTurnStartService` the effects). It exists because cache reads of long histories
dominate cost, and it is shaped by the prompt cache: a restart pays one cache rebuild, so it fires
only at turn start and only when the fresh conversation is estimated at no more than half the
measured context. The estimate is the first usage measured on the current native conversation, which
also makes the turn right after a restart ineligible. Restarts are refused, never forced: the turn
continues natively on any gap (an older item delivered neither verbatim nor beneath a summary),
background work, a control message, a restart continuation, or a group discussion. It needs an
installed plugin that supplies summaries; without one the thread keeps its native conversation.
The fresh conversation gets the same answer that approved the restart, because a second answer could
be worse once the old conversation is gone. The write that gives up the old conversation checks the
sources of that answer, and a change calls the restart off. After that write only a plugin whose
sources changed is asked again. The answer is held in memory, so a start retried after a server
restart asks again.
Native forks and threads held by another client never reach the check, because the fork path returns
first and the resume that precedes it fails. Codex is the only driver for now. A replacement
conversation, from a restart or a recovery, gets the 64,000-byte ceiling at preparation and
delivery, because it has no native history to protect; switches and forks keep the configured cap.
Checkpoint rollback reverts the native conversation each attempt recorded, so rolling back past a
replacement points the thread at the older conversation instead of over-reverting the new one.

Legacy v1 continuation uses a separate algorithm. It considers only user and assistant messages,
walks backward from the newest message, and builds a transcript suffix within a 32,000-character
budget. Do not describe that migration budget as the limit for portable handoffs.

Earlier servers stored summaries in `conversation_summaries` and its search tables. Purging a
deleted thread removes its summaries. Edits and rollbacks can leave the remaining summaries out
of date, so an export must check each summary's sources.

The server still accepts queued `conversation-summary.generate` effects and marks them complete
without calling a model. An unknown pending effect would count as an active turn and block its thread.

Built-in project memory is gone too. Its tables, migrations and preview reconcilers stay because
existing databases must still open. The [offline exporter](../operations/fork-adoption.md)
reads closed backups with the original schemas. Nothing
deletes a saved fact or its history. Old delivery receipts copied excerpts of other threads'
messages, so deleting a thread or project still blanks the excerpts that cite it. Edited messages and
rolled-back runs no longer do, so a reader of `project_knowledge_deliveries` must check those itself.
Queued `project-knowledge.*` effects settle the same way as the summary ones.
