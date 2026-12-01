# Secrets

Keep credentials in an external secret provider instead of storing raw values in T3 Code, and let agents request one-off secrets in a private card instead of chat history. The available providers depend on the connected environment.

> Note: **Settings → Secrets** is in preview and may not appear in every build. In-thread secret request cards from agents work everywhere.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the **T3 Code server machine**. On headless or remote servers, use a [1Password service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) so `op` doesn't wait for desktop approval.

1. Open **Settings → Secrets → Add provider** (configured per environment).
2. Select **1Password**, then enter a name and the account shorthand, sign-in address (without `https://`), or ID from `op account list`.

Other installed secret providers appear in the same picker with their own configuration fields. Configure and unlock the provider on the T3 Code server that will use the secret. Connecting from another device does not move its vault to that device.

## Connect LastPass

LastPass appears in **Settings → Secrets** when this environment's administrator has installed and
enabled its adapter on the Unix T3 Code server. Ask the administrator for the profile alias and
account email; [server setup](../operations/federated-provider-pilot.md#lastpass-vault-adapter)
describes how to configure them.

1. Open **Settings → Secrets → Add provider** and choose **LastPass**.
2. Enter a name, the exact account email and the host's profile alias, such as `work`.
3. Use a numeric item reference: `lastpass://123456789/password`,
   `lastpass://123456789/username` or `lastpass://123456789/note`.

Unlock the selected profile on the server before checking a reference or approving a secret
request. T3 does not open a LastPass login or unlock prompt. Locked profiles and items that require
a master-password reprompt cannot be read through this adapter.

The adapter reads existing items without editing the vault. It provides secret references for T3
credential fields and approved requests; browser filling and LastPass browser-extension support
remain separate capabilities.

## Use secret references

Credential fields in Settings (provider env vars, source control tokens, usage keys, device host tokens) include a source picker: choose **Value** for a literal value or select your secret provider and enter a reference in the format it shows. For 1Password, use `op://vault/item/field`.

- Click the check button to verify a reference immediately.
- T3 Code reads secrets on demand (e.g. when starting a provider). If the vault is locked, unlock it on the server and click **Refresh** in **Settings → Providers**.
- If a provider's code is disabled or unavailable, its saved configuration and references remain. Uses of those references fail until the provider is available again; they do not switch to another source.
- Explicitly removing a configured secret provider clears fields referencing it in T3 Code without deleting credentials from the external vault.

## When an agent asks for a secret

When an agent calls `request_secret`, T3 Code displays a private card in the thread (web, desktop, and mobile) instead of asking you to paste into chat.

- Enter a value (or pick an external secret reference if configured and permitted) and click **Save securely**, or **Decline**.
- Values never appear in conversation history. For T3 tools, the secret is passed directly without exposing it to the agent; for shell commands, the card tells you that the value is written to a private temporary file readable by the agent's commands for ~24 hours.

When a card is answered with an external reference, T3 stores an approval record first. The
requesting agent's original run has two minutes to consume it. T3 then reads the vault afresh and
delivers the value once to the selected tool or file flow. Unlock the vault on the execution host
before approving. A locked vault, Stop, revoked access or changed provider configuration refuses
delivery; a new request and approval are required after failure or expiry.

The approval record does not contain the vault value. A tool that accepts the delivered secret
can still save it in its own credential storage, and file delivery still creates the private
temporary file described by the card. Settings reference bindings continue to use their existing
refresh/cache behavior. Browser credential fill is a separate capability.
