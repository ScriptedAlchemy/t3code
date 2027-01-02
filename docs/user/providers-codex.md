# Codex

Choose **Set up** on the Welcome page or **Settings → Providers → Codex → Sign in**. For another device, enable device code sign-in in ChatGPT security settings and enter the displayed code on the linked page. Alternatively choose **Use API key** or run `codex login` on the host.

## Use multiple accounts

Choose **Settings → Providers → Add provider → Codex** for a second CLI login. Sign in on the host using a fresh directory.

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

## Connect a ChatGPT account

**Add provider → Codex → Connect a ChatGPT account instead** (**ChatGPT** on mobile) runs a separate copy without CLI features such as image generation, subagents and usage windows. If remote sign-in stalls, paste the full localhost redirect into the sign-in panel.

On web or desktop finish work before **Switch to Codex CLI → Switch**. Switching stops running threads and resumes from summaries. Check the CLI login first, especially on the main instance. **Switch back** reverses the choice.

## Connections from plugins

A [plugin](./plugins.md) can route an account through another service. Install and set it up in **Settings → Plugins**, then select **Connect an account** there, or open the account in **Settings → Providers** and choose it at **Connection** under **Setup**. Use an existing CLI installation for a prepared Codex account.

The account uses the exact model IDs in the selected endpoint's catalog. In **Models**, you can hide, favorite, or reorder them for that account. These changes leave the endpoint catalog untouched. If the profile or plugin is missing, that account stays unavailable. Choose an available profile or **Direct** to use the account's saved configuration. Accounts that used the former CLI proxy switch need an explicit choice. Provider terminals require **Direct**.

## Features and options

- **Persistent** reasoning can consume limits faster. T3 Code overrides `model_reasoning_effort` when you explicitly select a level.
- For supported accounts enable image generation in new sessions with `-c features.image_generation=true` in **Launch arguments**. For audio install and enable Sound and type `$sound`.
- For MCP OAuth select **Settings → Tools → Sign in**, approve in your browser and paste the redirect into **Finish sign-in**.
- `/feedback <description>` uploads the conversation and Codex logs to OpenAI.

## Use Mac apps

Codex can work in Mac apps such as Calculator with its native Computer Use. Set it up in Codex on the Mac that runs T3 Code, then ask in plain language. It controls that Mac, even from a remote client. macOS permissions, project restrictions and confirmations still apply.

For an account with its own Codex home, also install the **Codex Computer Use** [plugin](./plugins.md) on that Mac. It adds the tool from `~/.codex` to the account's home and tells Codex where the instructions are. If this worked before an update, install the plugin to keep it. Homes that are already set up stay as they are, and Computer Use stays off where you turned it off.

To turn it off for one account, set `enabled = false` in the `[plugins."computer-use@openai-bundled"]` table of its `config.toml`.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
