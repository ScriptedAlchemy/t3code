# Search conversations outside T3

In **Settings → Plugins**, select the environment that holds the conversations and [install **External history**](plugins.md#install-a-plugin). Restart that server and reload connected clients.

This search was built in before it became a plugin. If you had turned it on, the server keeps your setting, and Settings tells you to install the plugin.

Return to **Settings → Plugins** and open **External history**. Turn on **Allow external history search**, then choose **Search external history**. Web, desktop, and mobile search the selected server's sources, including when you connect remotely. The search screen uses the app's language when your version of the plugin includes it, and English otherwise. If the app says to update instead, update T3 Code on that server, then its External history plugin.

External history finds supported agent conversations automatically. You never enter a path, and local transcript discovery does not need an enabled provider. Choose a source, enter text, and search. Opening the screen again checks for newly available stores.

## Automatically discovered history

T3 checks the default and configured homes for Claude Code, Codex, Pi, and OpenCode. Shared homes appear once. Claude Code and Pi use local transcripts. OpenCode uses its current local database format; older formats appear as unsupported. Codex uses its existing app-server history reader and requires an enabled provider with a compatible installed version.

Claude sessions marked as T3 conversations and Codex conversations with a T3 originator are excluded. T3's managed homes are excluded from local discovery. Older sessions without an origin marker can still appear. T3 never scans Downloads.

Directory filters appear when the selected source supports them. Archived conversations are available only for sources that support that filter. Providers without a verified readable history format appear with a reason under the source list.

## Search and verify evidence

Search matches literal text without regard to case across complete visible messages and tool evidence. It can find old messages and messages earlier in long conversations. Search skips pages without matches and shows the total number of items examined. Select **Stop** to pause and **Resume** to carry on from the same place. An older server or plugin searches for a few seconds at a time and offers **Continue search** instead.

Open a match to read its original visible evidence in pages. A digest binds the result to the complete evidence. Changed or missing sources require a new search. Appending to a local transcript can invalidate an earlier result. Pages preserve Unicode boundaries. Oversized evidence produces an explicit capacity error.

Connected agents can use `t3_external_history` to discover sources, search, and verify original text. Delegated subagents cannot use it. Search does not import or resume a conversation, generate summaries, or create a disk index. Turning it off refuses further searches and agent reads, and clears results and messages open on connected clients. It does not delete the original history.

Disable the plugin and restart the server to remove its settings entry and agent tool. Turn off search before disabling the plugin if you want it to stay off when you reinstall.
