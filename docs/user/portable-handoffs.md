# Context in portable handoffs

When you switch providers mid-thread, continue after a portable restart, or fork a thread the provider cannot resume natively, T3 Code transfers a budgeted selection of conversation history to the new provider session.

## What transfers

- Short conversations transfer intact.
- Longer conversations prioritize the original request, recent user/assistant turns (including partial work from interrupted turns), and key activity like command outcomes.
- Your new prompt is never shortened to make history fit.
- Codex receives historical messages directly when supported; other providers receive attributed conversation context.
- Reasoning traces, raw tool-call state, and attachments are not copied.
- Omitted history is referenced so the agent can retrieve saved messages on demand using T3 Code's thread-reading tool. Still, repeat any critical constraint in your next message if you want to be sure.

Project knowledge referenced in an earlier message travels with that message exactly as it was
sent, even if the fact has since been edited. Forgotten facts are removed, and excerpts whose
sources were removed or changed are withheld. Retained knowledge counts toward the same history budget.

The handoff includes references to omitted history. The agent can use T3 Code's thread-reading tool
to retrieve saved messages and activity, including the remainder of a long item. For an important
constraint, you can still repeat it in your next message. Unless an installed plugin supplies
summaries, a handoff is a budgeted selection, not a summary.

## Conversation summaries

T3 Code does not summarize conversations itself. An installed plugin can supply summaries, so older
history that would not fit in a handoff arrives as a short summary instead of being left out. T3 Code
uses a summary only when more history arrives with it than without it, and the newest messages still
arrive word for word. The handoff names the plugin and says when its summary is missing. Without
such a plugin, handoffs still work: they carry the history that fits and point to the rest.

## Restart large threads from summaries

A long thread sends its whole history to the provider on every request. With a plugin
that supplies summaries, T3 Code can instead continue a large Codex thread in a fresh provider conversation that starts
from the newest messages, word for word, and summaries of everything older. Later requests then
carry far less context.

Set **Restart large threads from summaries** in **Settings → Labs → Zack** to a number of tokens,
for one project or every project. Leave it empty to turn it off, which is the default. It needs
an installed plugin that supplies summaries; without one, threads continue as they are. When a Codex thread's measured context reaches the number, the next
message you send starts the fresh conversation. A divider in the thread shows that it happened and
how many tokens the old conversation held.

A restart rebuilds the provider's prompt cache once, so T3 Code keeps restarts rare. It restarts only
when the fresh conversation would be at most half the old one, and never twice in a row. It keeps the
current conversation when background work is still running, for
`/compact` and `/goal`, and whenever any older message would arrive neither
word for word nor in a summary. The provider's own reasoning and tool state do not carry over. The
agent can read the original messages with T3 Code's thread-reading tool. Rolling back to a turn before a
restart returns to the earlier provider conversation.

Other providers are not affected. Claude keeps its own [idle compaction](./providers-claude.md#compact-long-conversations).

If the target session doesn't have enough context room, T3 Code automatically starts a fresh provider session with a bounded history selection and sends your request—no manual `/compact` needed. If your request and attachments alone exceed the model's window, shorten the message or choose a larger-context model.

A handoff must leave room for existing provider context, your request and attachments, instructions,
tools, and subsequent work. If the target conversation has no room for the handoff, T3 Code starts
a fresh provider conversation with a bounded selection of saved history and sends your request
automatically. You do not need to compact manually. If the request and attachments leave too little
room even in a fresh conversation, shorten the request or select a larger-context model. T3 Code
never shortens your request to make it fit.

Recovery leaves running background work intact. Let it finish or stop it before retrying the handoff.

Server operators can set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` to change the initial history allowance
(default 16,000; clamped to 1,024–64,000). A fresh provider conversation always gets 64,000,
because it has no earlier context to protect. This is an upper bound, not a provider context-window
guarantee. Text accounting conservatively charges one token per UTF-8 byte, including attribution
and JSON escaping. Imported history has a separate 64,000-byte ceiling; your current input and
attachment payloads do not consume that ceiling.

T3 Code uses available capacity information for your selected model and options, together with
provider context telemetry. Starting a fresh provider conversation clears prior usage, while keeping
known model capacity. Changing models or context-window options discards stale usage and compaction
thresholds.

When no capacity information is available, T3 Code assumes a 128,000-token window. It reserves at
least 16,000 tokens, or a quarter of the window when larger, for instructions, tools, and subsequent
work. Images reserve an estimated 8,192 tokens each, independent of their file size; other
attachments reserve 4,096 each for their references. Existing context is estimated from saved
activity when usage telemetry is unavailable. Known smaller windows still constrain the handoff.
These are fallback estimates, not exact token counts. Image resolution, custom models, and hidden
native context can differ, so the provider may still reject an input.
