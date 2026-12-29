# Architecture

T3 Code keeps execution in the environment that owns the workspace. Web, desktop, and mobile
clients control it over authenticated RPC. A remote client must never substitute its own filesystem,
provider credentials, or machine state for the environment's. The desktop app bundles a server,
but its renderer follows the same boundary.

## Ownership boundaries

- **Server (`apps/server`).** Owns provider processes, terminals, Git, checkpoints, durable state,
  and project files.
- **Client runtime (`packages/client-runtime`).** Owns shared connection management and domain
  state across web, desktop, and mobile so reconnect and multi-environment behavior do not diverge.
  Clients supply platform services and UI. See [connection runtime](./09_connection-runtime.md) and
  [remote environments](./05_remote.md).
- **Contracts (`packages/contracts`).** The typed wire boundary between independently versioned
  clients and servers. Subscriptions send only the state a client needs. Authentication of a socket
  does not authorize every method on it; see [environment auth](./04_environment-auth.md).
- **Providers (`packages/provider-*`).** Provider-specific protocols and quirks stay behind an
  adapter. Orchestration and clients read capabilities, never provider names. See
  [providers](./03_providers.md).

## Settings ownership

Client preferences live in the current client; environment defaults and project overrides live on
their owning server. An unavailable settings target must never fall back to another environment.
**All environments** is an explicit bulk edit of currently connected servers, not a durable global
default or sync promise.

## Browser and secret provider extensions

Federated vault drivers extend the existing secret-provider catalog and `SecretReference` format.
The server loads the catalog before Settings so it can validate provider configuration before
hydrating accounts. The catalog reserves provider kinds for their owners even if a release is
disabled or unavailable. Settings keeps the instance IDs, references, and private configuration on
the owning server. Clients receive only declared public fields for available drivers and a redacted
descriptor for unavailable ones. A desktop vault is never an implicit fallback for a remote
environment. Host authentication and bootstrap credentials are independent of the vault catalog.

Selecting a secret, unlocking a vault and permission to consume a value are separate decisions. The
host owns approval and delivers a value only to the approved consumer. A plugin can require approval
of each use, but only by declaring it, so its code can neither grant access nor delay a refusal. A card
keeps the rule it was opened under. Plugin code never sees
approval state, and values stay out of plugin state, transcripts and ordinary RPC. An approval
belongs to its original request, authenticated grantor and execution lifetime. The broker reads the
driver afresh outside the thread command lock, so Stop still works, and keeps the approval active
through the final privileged write. A relevant configuration change invalidates the approval even
if it is later changed back.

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

Orchestration state is decided as events, and persisted projections are the source of truth once
applied. The [orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts) serializes
commands and decides events from current state.
[EventSink](../../apps/server/src/orchestration-v2/EventSink.ts) commits events, persisted
projections, command receipts, and outbox effects in one database transaction, then notifies
subscribers.

The [effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts) runs side effects after
commit and feeds results back as commands. A command acknowledgement therefore means intent
committed, not that provider, checkpoint, or follow-up work finished. Never put external I/O in the
database transaction. Keep it out of command decisions too, except for short local file system reads
that decide whether to accept the command: moving a thread checks that the destination folder
exists, and a rewind that restores files resolves real paths to check that no other thread shares
the worktree. Effects tied to a lost provider process are retired on recovery rather than replayed.
Effects run in separate worker lanes by kind so a hung provider call cannot hold up a Stop or
cleanup, but one thread's effects still run in order across lanes.

The event log retains only a bounded replay window, so projections cannot be rebuilt from scratch
from the log. Retained events must remain decodable across upgrades: schema changes affect stored
history at startup, not just live RPC traffic.

Projected steps (tool calls, their output, reasoning) are not permanent either. Where the Labs
setting `deleteOldToolCalls` is on,
[step retention](../../apps/server/src/orchestration-v2/StepRetention.ts) deletes them in the
background, without an event: the text a person or a later provider needs is in the messages. A
feature must not depend on an old step or its output, and a reader must not treat a missing one as
an error. Output that has to last belongs in a message, an attachment, or a row flagged
`inline_work_output`. Retention keeps execution nodes while their steps remain because plugins read
them directly. Each batch that changes evidence reserves a sequence in the event log and records
a thread invalidation in the same transaction. Evidence cursors include these gaps even when the
application event stream is idle.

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

A provider turn ending and follow-up work settling (checkpoints, diffs, PR sync) are separate
milestones. Late finalization must not keep the client showing provider work as active or extend
recorded provider duration.

A run is `completed` when its provider turn ends; the turn-end checkpoint is captured afterwards as
an outbox effect, ordered behind the thread's earlier effects. Until that capture commits, readers treat the missing
checkpoint as pending, and command decisions still see the run as `waiting`, so steers, queued
turns, rollback and restore line up behind the capture.

Checkpoints use hidden Git refs so workspace snapshots never add commits to the user's branch.
Reverting a checkpoint must coordinate workspace state with the provider conversation: if the
provider cannot roll back its conversation, reject the revert before touching the filesystem.

Thread settlement is server-owned. Clients render persisted settlement state rather than deriving it
from local clocks or PR caches.

## Pull requests

Agents' pull request reads share the UI's `PullRequestService` caches, rate-limit pauses and quota
guard. The gate on their `gh` commands may refuse one but must never rewrite it: `PullRequestSyncReactor`
links new pull requests, and notices merges made outside T3, by parsing the command text.

Current clients no longer check the `threadPullRequests` and `threadPullRequestLinking` capabilities,
but older ones do. Keep advertising both, and keep reading and writing `linkedPullRequest`.

## Desktop process isolation

Native capabilities that can crash or stall (such as accessibility or window-capture helpers) run in
isolated child processes or workers with deadlines. The Electron main process loads native modules
itself only through dynamic imports, never top-level ones, and anything it loads during startup can
delay or crash the launch. Keep that to short system calls startup needs, such as the Windows
registry reads through `ffi-rs` and `koffi` before the first window. Clerk's bridge also loads
`@clerk/electron-passkeys` there, before Electron is ready.

See the [glossary](./00_glossary.md) for shared terms and the
[development runbook](../operations/00_development.md) for setup and checks.
