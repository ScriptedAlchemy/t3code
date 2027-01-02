# Secrets

Keep credentials in an external secret provider instead of storing raw values in T3 Code, and let agents request one-off secrets in a private card instead of chat history. The available providers depend on the connected environment.

## Connect 1Password

Install the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the host. Sign in there or configure headless access below. In **Settings → Secrets → Add provider** enter a name and account ID or sign-in address without `https://`. This preview setting may be unavailable in some builds.

Choose that provider in a credential field and enter `op://vault/item/field`. Use item IDs for titles with special characters. Click the check button to verify. If locked, unlock on the server and refresh the provider. Configure and unlock the vault on the server that uses it, not on the connecting device. Removing a provider clears its references in T3 Code without deleting the vault contents.

## Headless 1Password

**Agents can read vaults accessible to the server token.** Grant only necessary vaults. Choose one method in the server environment or a [`service.env`](./background-service.md#configure-the-service-environment) file protected with `chmod 600`.

- **Service account**. In 1Password → **Developer → Service Accounts** create a read-only account and save the one-time token as `OP_SERVICE_ACCOUNT_TOKEN`. Personal, Private and Employee vaults aren't available.
- **1Password Connect**. Deploy the API and sync containers. Set `OP_CONNECT_HOST` to the reachable HTTPS URL and `OP_CONNECT_TOKEN` to the scoped token. Leave `OP_SERVICE_ACCOUNT_TOKEN` unset. Test `curl -fsS "$OP_CONNECT_HOST/health"`.

Restart with `t3 service restart`. Add the provider as above using `my.1password.com` (ignored for token access). In a shell with the same variables, verify a real reference without printing it:

```sh
op read "op://Automation/provider-token/credential" >/dev/null && echo "Secret read"
```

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

To update, run `install` again with the new package. Every change applies at the next restart. A restart also ends browser fill approvals that an agent has not used yet, so it has to ask again.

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

## When an agent asks for a secret

Use the private request card and choose **Save securely** or **Decline**. T3 tools can use a value directly. For shell commands the agent can read the temporary file for about 24 hours. You can choose an external reference if configured and permitted; T3 Code resolves it when you answer and keeps the value for one use for up to 24 hours.

### Approve a browser fill

An agent can ask to fill one field in its browser. The card shows the website and the field.
**Approve fill** fills it once without submitting the form. T3 Code reads a vault reference only
when it fills that field. The website's own scripts see the
value as soon as it is filled and may act on it. The agent can read it back from the page too, and a
filled text or email field can then appear in the conversation through the agent's page snapshots.

Some websites send their form in the page address. If the agent submits one of those, the value becomes
part of that address, and T3 Code can save it in the conversation and in its logs, like any page the
agent visits. Use a password you can change if you are not sure how the website signs in.

You have about two minutes to answer. If the page changes, you take control of the browser, or the
time runs out, the card closes and the agent has to ask again. This works in the browser T3 Code runs
on the server, not in tabs the desktop app draws.

## Pasting API keys

On web and desktop paste one key per line or `NAME=value`. Review every line before sending. Detection can miss keys and older servers paste plain text. `Cmd/Ctrl+Shift+V` bypasses detection.

Choose **Secure key** or **Secure all** to give the agent file references for about 24 hours. Secure them again when switching machines. **Paste as is** puts the key in your message.
