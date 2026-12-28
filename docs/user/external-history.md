# Search conversations outside T3

In **Settings → Plugins**, select the environment that holds the conversations and [install **External history**](plugins.md#install-a-plugin). Restart that server and reload connected clients.

This search was built in before it became a plugin. If you had turned it on, the server keeps your setting, and Settings tells you to install the plugin.

Return to **Settings → Plugins**. Under **LCM (lossless context management)**, select the environment name beside **External history**. On mobile, select the environment under **LCM: external history**. In the Nitro mobile trial, open **External history** in the plugin list instead. Turn on **Allow external history search**. Web, desktop, and mobile search the selected server's sources, including when you connect remotely. You can also open **External history** in **Settings → Plugins** and choose **Search external history** on any client. This screen is in English.

External history finds supported agent conversations automatically. You never enter a path, and local transcript discovery does not need an enabled provider. Choose a ready source, enter text, and search. **Refresh sources** checks for newly available stores.

## Automatically discovered history

T3 checks the default and configured homes for Claude Code, Codex, Pi, and OpenCode. Shared homes appear once. Claude Code and Pi use local transcripts. OpenCode uses its current local database format; older formats appear as unsupported. Codex uses its existing app-server history reader and requires an enabled provider with a compatible installed version.

Claude sessions marked as T3 conversations and Codex conversations with a T3 originator are excluded. T3's managed homes are excluded from local discovery. Older sessions without an origin marker can still appear. T3 never scans Downloads.

Directory filters appear when the selected source supports them. Archived conversations are available only for sources that support that filter. Providers without a verified readable history format appear with a reason under the source list.

## Search and verify evidence

Search matches literal text without regard to case across complete visible messages and tool evidence. It can find old messages and messages earlier in long conversations. Search automatically skips pages without matches and shows the total number of items examined during the search. You can stop and resume scanning. Use **Continue search** to look for more matches.

Open a match to read its original visible evidence in pages. A digest binds the result to the complete evidence. Changed or missing sources require a new search. Appending to a local transcript can invalidate an earlier result. Pages preserve Unicode boundaries. Oversized evidence produces an explicit capacity error.

Connected agents can use `t3_external_history` to discover sources, search, and verify original text. Delegated subagents cannot use it. Search does not import or resume a conversation, generate summaries, or create a disk index. Turning it off refuses further searches and agent reads, and clears results and messages open on connected clients. It does not delete the original history.

Disable the plugin and restart the server to remove its settings entry and agent tool. Turn off search before disabling the plugin if you want it to stay off when you reinstall.
