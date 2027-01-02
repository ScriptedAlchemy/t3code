# Architecture

Run work on the environment that owns it, even when desktop bundles a local server.
Never redirect a settings write to another host. **All environments** edits currently
connected hosts once. Client preferences stay local.

## Browser and secret provider extensions

Federated vault drivers extend the existing secret-provider catalog and `SecretReference` format.
The server loads the catalog before Settings so it can validate provider configuration before
hydrating accounts. The catalog reserves provider kinds for their owners even if a release is
disabled or unavailable. Settings keeps the instance IDs, references, and private configuration on
the owning server. Clients receive only declared public fields for available drivers and a redacted
descriptor for unavailable ones. A desktop vault is never an implicit fallback for a remote
environment. Host authentication and bootstrap credentials are independent of the vault catalog.

Ordinary requests resolve a vault reference when the user answers. The server keeps the value for
one use for up to 24 hours. A browser fill instead keeps a short-lived approval for one captured
field. Plugin code never sees approval state, and values stay out of plugin state, transcripts and
ordinary RPC. A browser approval belongs to its original request, authenticated grantor and
execution lifetime. The broker reads the vault outside the thread command lock so Stop still
works. It checks the approval through the final write. A relevant configuration change invalidates
the approval even if it is later changed back.

Browser extensions get a [controller](../../packages/plugin-api/src/browser.ts) scoped to the
current preview tab. The browser host owns the isolated guest and its browser APIs. The controller
exposes a display URL and a tab lifetime for preview controls. It cannot name a credential
destination: the host observes the actual origin, profile, tab incarnation, frame, document, and
field itself. Permission to fill once is bound to that target, the environment, and the current
control owner. It is checked after approval or vault unlock and again when the browser host executes
the fill. Navigation, target replacement, a control change, or revocation ends a pending fill, and
its card closes with it. Embedded frames may navigate: they cannot move a field in the page's own
document. A form or submit button that points to another site is refused.

Approval to fill authorizes only the fill, and the fill never submits. It sends the page one `input`
event, because a framework that owns the field would otherwise submit its old value, so page scripts
can react. The host reports a fill only if the value is still there afterwards. If the browser loses the
acknowledgement, the outcome is uncertain and another attempt needs a new approval. The agent gets
status without the credential. The destination page can read a filled value, and so can an agent that
reads the page: a guarantee against readback would also require redaction in browser observations.
The broker assumes trusted vault drivers.

See the [pilot limits](../operations/federated-provider-pilot.md#preview-browser-extensions) and
the [browser and vault design proposal](https://chatgpt.com/space/page_924153ab19408191a044e9794562c481).

## Durable intent and side effects

- Acknowledgement means [intent committed](../../apps/server/src/orchestration-v2/EventSink.ts).
  Commit commands, events, projections, receipts and outbox together. Notify after commit.
  Running provider progress is the exception. [The buffer](../../apps/server/src/orchestration-v2/ProgressBuffer.ts)
  publishes before saving. A crash can lose active text and tool updates since the last successful
  save. The normal window is 10 seconds. Storage failures can extend it.
  Read progress through [ProjectionStore](../../apps/server/src/orchestration-v2/ProjectionStore.ts).
  Direct SQL can miss pending updates and the event table omits them even after a save. Plugin
  evidence therefore [saves changed steps first](../../apps/server/src/orchestration-v2/stepEvidence.ts),
  rebuilds omitted step nodes through the store and names saved records in `orchestration_v2_progress_changes`.
  Keep I/O outside decisions except short local checks needed to accept a command.
- [Workers](../../apps/server/src/orchestration-v2/EffectWorker.ts) preserve per-thread ordering
  across lanes. A hung provider must not block Stop or cleanup. Retire lost-process effects on restart.
- The bounded log cannot rebuild projections. Preserve them and keep old events decodable across upgrades.
  [Step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) can remove steps silently. Persist lasting output in messages, attachments or `inline_work_output`.
  Retention keeps stored execution nodes while their steps remain.
  Changes reserve an event sequence and record thread invalidation in the same transaction, even
  when the application event stream is idle.

### Agent request keys

A `clientRequestId` on a tool call that changes something names one request for good within the
calling environment, thread, and tool. It outlives the provider session, so
[request identity](../../apps/server/src/mcp/requestIdentity.ts) must never include provider
credentials. New work needs a new key, even after a restart.

- A retry with the same arguments returns the original IDs and starts nothing new, except that it
  resumes unfinished worktree setup for an empty launch. It never undoes later edits or restores a
  deleted schedule. Changed arguments are refused, apart from those that do not change the work,
  such as how long to wait for a delegated task.
- The [receipt](../../apps/server/src/mcp/AgentRequests.ts) commits with the command it describes. It
  holds identifiers and a fingerprint signed with a key from the server secret store, never prompts
  or tool output. Keep the secret store with the database when moving or restoring either: without
  the original key, a retry cannot be compared and is refused.
- Outside MCP clients and calls without a key get no receipt. Secret requests check their own cards.
  Writes to a linked environment have [one more rule](./05_remote.md#peer-links).

## Turn completion and checkpoints

Provider duration and activity end with the provider turn. Until its checkpoint commits,
readers show capture pending and commands wait behind it. Keep checkpoints off the user's branch.
Reject unsupported conversation rollback before touching files. Only the server decides settlement.

## Pull requests

Agents' pull request reads share the UI's `PullRequestService` caches, rate-limit pauses and quota
guard. The gate on their `gh` commands may refuse one but must never rewrite it: `PullRequestSyncReactor`
links new pull requests, and notices merges made outside T3, by parsing the command text.

Current clients no longer check the `threadPullRequests` and `threadPullRequestLinking` capabilities,
but older ones do. Keep advertising both, and keep reading and writing `linkedPullRequest`.

## Desktop process isolation

Isolate potentially blocking native calls in workers or children with deadlines.
Load native modules dynamically in Electron main. Only launch-critical work belongs before the first window.
