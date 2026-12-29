# Secrets

Keep credentials in an external secret provider instead of storing raw values in T3 Code, and let agents request one-off secrets in a private card instead of chat history. The available providers depend on the connected environment.

> Note: **Settings → Secrets** is in preview and may not appear in every build. In-thread secret request cards from agents work everywhere.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Select **1Password**, then enter a name and the account shorthand, sign-in address (without `https://`), or ID from `op account list`.

Configure and unlock the provider on the T3 Code server that will use the secret. Connecting from another device does not move its vault to that device.

## Install another vault

1Password is built in. Other vaults need a vault plugin. You install it from the command line on the machine that runs T3 Code, not in **Settings → Plugins**.

A vault plugin runs with full access to that machine and reads the secrets you point it at. Install one only from a publisher you trust. T3 Code keeps its own copy and checks the files at every start, so the publisher can't change them later. The check proves the files are the ones you chose, not that they are safe.

1. Get the package from its publisher, as a folder or an HTTPS address, and its SHA-256. Get the SHA-256 from a place you trust, not from beside the download.
2. Install it on the server machine:

   ```bash
   t3 plugins vault install <folder-or-address> --lock-sha256 <sha256>
   ```

3. Wait for running agents to finish, then restart that server.
4. Open **Settings → Secrets → Add provider** for that environment and select the vault.

To update, run `install` again with the new package. Every change applies at the next restart. A restart also ends approvals that an agent has not used yet, so it has to ask again.

```bash
t3 plugins vault status
t3 plugins vault disable <plugin-id>
t3 plugins vault enable <plugin-id>
t3 plugins vault rollback
```

- `status` checks the files of each enabled vault and says why one can't run. It skips the files of disabled vaults, which `enable` checks. It doesn't show what a running server has loaded. Vaults don't appear in `t3 plugins list`.
- `disable` keeps the vault's settings and your references. Fields that use them stop working until you enable it again. They never switch to another vault. To clear them, remove the provider in **Settings → Secrets**.
- `rollback` restores the whole previous selection, including which vaults were on. Run it again to undo it. A vault that already can't run stays unavailable and doesn't block the others. If the rollback would change that vault or turn it on, T3 Code refuses and names it.

A new package with the same plugin ID takes over that vault's settings and references, even from another publisher. A plugin with another ID can't use a vault type that is already taken.

If T3 Code keeps its data in another folder, add `--base-dir <folder>` to each command.

### Set the vault when the server starts

If `T3CODE_SECRET_PROVIDER_PLUGINS` is set where the server starts, T3 Code uses only that selection and ignores the vaults you installed, even if the variable is empty. Existing setups keep working. T3 Code downloads such a vault again at every start without checking whether its files changed, so prefer `install`. To switch, install the package, remove the variable and restart.

The variable holds one line of JSON from the publisher. Never put credentials in it. The vault's address must use HTTPS, or HTTP on the same machine.

- **[Background service](./background-service.md#configure-the-service-environment)**, also on a remote server: add it to `service.env` on that machine, in single quotes: `T3CODE_SECRET_PROVIDER_PLUGINS='<selection>'`.
- **Started from a terminal**: export it in that terminal first.
- **Desktop app**: it must be in the environment the app itself starts with. The app doesn't read it from your shell profile or pass it to a server in WSL.

### If a vault doesn't work

- **The vault is missing or unavailable:** run `t3 plugins vault status`, then check the server log for `Selected secret provider plugin is unavailable` or `Cannot use the installed secret provider plugins`. Install the same package again to repair damaged files. If `status` says the plugin was built for a different version of T3 Code, get a package from its publisher built for the same Effect version as your T3 Code. The versions must match exactly, so a T3 Code update can make an installed vault unavailable.
- **The server doesn't start:** the variable is invalid or claims a vault type that another plugin has. Remove it and start again. A damaged or conflicting installed vault doesn't stop the server.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your secret provider and enter a reference in the format it shows. For 1Password, use `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If the vault is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- If a provider's code is disabled or unavailable, its saved configuration and references remain. Uses of those references fail until the provider is available again; they do not switch to another source.
- Explicitly removing a configured secret provider clears fields referencing it in T3 Code without deleting credentials from the external vault.

## When an agent asks for a secret

When an agent calls `request_secret`, T3 Code displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

- Enter a value (or pick an external secret reference if configured and permitted) and click **Save securely**, or **Decline**.
- The card never adds the value to conversation history. For T3 tools, the secret is passed directly without exposing it to the agent; for shell commands, the card tells you that the value is written to a private temporary file readable by the agent's commands for ~24 hours.
- T3 Code keeps your answer for one use, for up to 24 hours. It reads an external reference when you answer.

### Approve each use

To approve every use of a vault secret instead, install **Approve each secret use** in
**Settings → Plugins** on that environment and restart it. The plugin can only make access stricter,
and it never sees a secret. After you disable it and restart, new requests are kept for one use again.
A card that was already open keeps its rule.

The plugin can stop running, for example when an update of T3 Code needs a newer version of it. New
requests are then kept for one use as well. Each new card says that approval is off, and so do
**Settings → Plugins** and **Settings → Secrets**. Update the plugin and restart to turn it back on.

If you used T3 Code before this became a plugin, it goes on asking for each use after the update. It
does so until the plugin has run once. To stop it, install the plugin, restart, then disable the
plugin and restart again.

When you answer a card with an external reference, the agent's current run has two minutes to use
the approval. For tool delivery, the consuming tool selects the destination when it claims the
reference. File delivery is tied to the request card. T3 Code reads the vault once and uses the
value only at that destination. Unlock the vault on the T3 Code server before
approving. A locked vault, **Stop**, archiving the thread, or changing the provider's settings
cancels the approval, and the agent has to ask again.

A tool that receives the secret can still save it in its own settings, and file delivery still
creates the private temporary file the card describes.

With the plugin, an agent can also ask to fill one field in its browser. That card shows the website and the field,
and **Approve fill** fills it once without submitting the form. The website's own scripts see the
value as soon as it is filled and may act on it. The agent can read it back from the page too, and a
filled text or email field can then appear in the conversation through the agent's page snapshots.

Some websites send their form in the page address. If the agent submits one of those, the value becomes
part of that address, and T3 Code can save it in the conversation and in its logs, like any page the
agent visits. Use a password you can change if you are not sure how the website signs in.

You have about two minutes to answer. If the page changes, you take control of the browser, or the
time runs out, the card closes and the agent has to ask again. This works in the browser T3 Code runs
on the server, not in tabs the desktop app draws.

## When you paste API keys

On web and desktop, paste one key per line, on its own or as `NAME=value`. Recognized keys appear as chips. Other lines stay in the draft, so check them before sending. Detection covers common key formats, including OpenRouter, Anthropic, OpenAI and GitHub. It can miss unfamiliar formats and keys embedded in prose. Public variables such as `VITE_*` are skipped. Older servers paste everything as text.

- Select a chip to check the value, rename it or remove it. If two keys have the same name, rename one or choose **Replace existing** on the duplicate.
- Choose **Secure key** or **Secure all** to save each key in a private file on the server. The agent can read the files for about 24 hours. Review your message before sending. It includes the names and file references. To switch machines, remove those references from the draft and secure the keys again on the new machine.
- **Paste as is** puts the full key in your draft after confirmation. **Ctrl+Shift+V** (**Cmd+Shift+V** on macOS) skips detection entirely.
- If the agent is asking for a secret, pasting a single key fills an empty hidden field on that request. You still choose whether to save it.
- If a question requires a minimum number of selections, pasted keys stay in your thread draft. Review them after you answer the question.
