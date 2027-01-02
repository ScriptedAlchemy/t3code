# Messages and context

## Attach files

Drag, paste or pick up to 100 files. Mobile also accepts shares from other apps. Uploads start immediately on the thread's machine. Wait for them to finish before sending or reloading.

- Images allow 10 MiB each and 80 MiB total. Other files allow 50 MiB each, up to 2 GiB on web and desktop for local or direct LAN/Tailscale connections. Provider limits still apply. Most agents get a video path. [Antigravity](./providers-antigravity.md#skills-and-attachments) can send video to Gemini.
- On local desktop, **Folder…** gives the agent a path without uploading.
- When answering an agent's **question**, choose **Attach files**, paste an image or tap the mobile attachment button. Only custom answers support files. The 100-file limit covers the entire set of answers. The agent gets saved paths.
- Messages allow 120,000 characters. Pastes of 32 KiB or more become files. `Cmd/Ctrl+Shift+V` pastes inline and **skips [secret detection](./secrets.md)**.

Open a file chip to preview. **Unlock** uses the password on your device. Save a copy before the host file moves or disappears. Right-click media or long-press on mobile for save options. Pause a video for **Copy video frame**.

## Reference work

- Select reply or plan text and choose **Cite**. Select the quote to add a comment. Change live formatting in **Settings → Chat → Rich text composer**.
- Type `@` for a thread, project path or model. A mention leaves the workspace and model unchanged. Agents read referenced threads on demand. Dragging a thread from an unlinked environment attaches a transcript instead.
- On web and desktop, type `#` and a PR number or search term.

Use inline context chips to open the source. Paste a plugin chip in the same T3 Code window you copied it from. If its link cannot be restored, remove it or attach it again.

## Project memory

To save decisions, conventions and constraints for a project, and have related ones sent with your messages, install the [TraceDecay](https://github.com/ScriptedAlchemy/tracedecay) plugin on the server that holds the project. Its **Project memory** panel lists and edits facts, and turns automatic recall on. Facts saved by earlier T3 Code versions stay in the server's database, but T3 Code no longer shows them or sends them to agents.

To search the current project's conversations and code symbols at once, choose **Search conversations and symbols** in the command palette or press `mod+alt+f`.

## Send while the agent is working

Choose **Settings → Chat → Follow-up behavior → Queue** for the next turn or **Steer** to change the current one where supported. For the opposite action, press `Cmd/Ctrl+Enter` (add Shift if that's your send shortcut) or long-press Send on mobile.

Find queued messages below the conversation or above the mobile composer. **Edit** preserves your draft. **Remove** cancels. **Send now** steers immediately, except for slash commands that must wait. On web and desktop, `Option/Alt+Up` at the start of the draft edits the newest queued message.

After a stop or restart, choose **Resume** in an empty composer to release paused messages. Mobile queues offline and resumes uploads on reconnect.

## Prompt stash

On web and desktop, `Cmd/Ctrl+S` stashes a draft after uploads finish. Press it in an empty composer to restore. Uploaded files require the original environment and expire after 24 hours. Choose **Attach again** if needed. Use Up and Down in an empty composer to recall sent prompts.

## Edit an earlier prompt

Choose **Edit from here** on web or desktop. **Revert and keep changes** rewinds the conversation and preserves files. **Revert files too** restores the checkpoint, **discarding your own later edits**. It requires an unshared worktree. Rewind needs provider support and can't undo external actions.

If the page closes during a rewind or the composer already has text, use **Put back in composer** or **Discard** above the composer. If the thread is gone, find the message in **Settings → Archive**.

## Drafts in several tabs

On web and desktop, unsent text and attachments are saved in the browser and shared between tabs. If two tabs hold different text for the same thread, each keeps its own and shows the other above the composer:

- **Use this version** puts it in the composer and keeps your current text as the other version.
- **Discard** deletes it after you confirm.

If a draft was already sent or changed in another tab, pressing Send sends nothing and shows the current draft instead. If browser storage is full or blocked, T3 Code says that the draft is not saved, so keep the page open.

## Commands and skills

Type `/` for commands or `$` for [skills](./tools.md). Use `:skill-name` to insert editable local instructions. Start provider commands at the beginning of a message.

- `/compact` reduces context where supported. `/clear` starts a new session with earlier messages still visible.
- `/fork` starts another thread through the last completed reply. Use [side chats](./thread-sidebar.md#side-chats) for a quick question.
- If a tool change hasn't applied, run **Restart agent session** from the command palette.

With the [pstack plugin](https://github.com/ScriptedAlchemy/t3-plugins/blob/main/plugins/pstack/README.md), its skills appear for every provider.

### One skills library for every provider

Share one set of skills between Claude, Codex, and Antigravity accounts, along with Cursor, OpenCode, and other agents that read `~/.agents/skills`:

1. In **Settings → Plugins**, install the **Skills library** plugin on the environment that runs your agents, then restart.
2. Turn on **Skills library** on the same page. T3 Code moves each skill folder into `~/.agents/skills` and links it back.

- **Conflicts**: Nothing moves for a skill whose copies differ, whose name differs only in case, or whose folder links to a file outside itself. The setting lists the paths. Fix or remove one copy, then select **Refresh**.
- **New skills**: A skill you add to `~/.agents/skills` by hand reaches Claude and Antigravity at the next refresh, server start, or new account.
- **Turning it off**: Claude and Antigravity get their own copies back, and the links are removed. Codex keeps reading `~/.agents/skills`. Turn sharing off and wait for the folders to be restored **before** you disable or uninstall the plugin, which would otherwise leave the links in place.

Each environment has its own library.

## Goals

With Codex, Claude, Grok Build, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex, Grok Build, and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Custom models and defaults

Choose a default in **Settings → Threads** on web or desktop. A project's available default takes priority over the environment's. Without either, T3 Code tries your last selection. Add unlisted models in the provider’s **Models** section under **Settings → Providers** except for Antigravity.

Use Tab or Right Arrow to accept a suggested prompt (space on mobile) or Escape to dismiss. Suggestions use your plan. Disable **Settings → Threads → Suggest next prompt** to stop requests.

## Switch providers

When switching providers or resuming a fork without native history, repeat essential constraints and reattach files. The new session gets selected history, prioritizing the original request and recent turns. It can retrieve older messages. Attachments and reasoning traces don't transfer. Set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` on the server to change the initial allowance (default 16,000 tokens, range 1,024–64,000).

For summary plugins and restart behavior, see [Portable handoffs](./portable-handoffs.md).

## Activity log

Expand a step to inspect commands and output or **Open diff**. Under **Settings → Chat → Tool calls in chat** (**Appearance** on mobile), hide successful calls or select **Zen** to hide intermediate messages too. Approvals, questions and errors remain visible.

On web and desktop, **Settings → Chat → Screen reader announcements** reads progress. **Screen reader window title** exposes thread and project names on shared screens.

## Read replies aloud

In **Settings → Voice → Read aloud**, choose a device voice, download a model on the environment or select a paid provider. Cloud voices send reply text through your environment to that provider. Check local model licenses before commercial use. Choose **Read aloud** beside a reply to start or stop, or select text → **Read from here**. For dictation see [Voice input](./voice-input.md).
