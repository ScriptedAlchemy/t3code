# Usage and limits

Open **Usage** (`mod+u`) and enable **Show in Usage** for each provider you want scanned under **Settings → Providers**. This allows reading local history and, for some providers, sign-in data. Costs estimate API prices and can differ from your bill. `/wrapped` shows your year.

Scanned history defaults to 92 days. Change `usageHistoryRetentionDays` in `userdata/settings.json`. Views cover up to 90 days.

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices and `accessRequests` for providers awaiting permission.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity can count the same Google account once per environment. It hides Claude and GPT limits until you use some of them. To always see them, turn on **Other models** in the **…** menu next to Antigravity. **Use reset** spends banked Codex or Claude reset credits where supported.

## Connect a CLIProxyAPI hub

T3 Code can read hub limits without a plugin. Adding a usage source leaves your accounts' connections unchanged.

1. Open **Settings → Providers → Usage sources** and choose the environment.
2. Select **Add source** or, on mobile, **Add usage source**. Choose **CLIProxyAPI hub**.
3. Enter the hub URL and its **Management key**. Save the source.
4. Check **Usage → Limits** for pooled Codex, Claude, and Grok accounts. You can redeem available Codex credits with **Use reset**.

### Route an account through the hub

To send requests through the hub, [install the CLIProxyAPI plugin](plugins.md#install-a-plugin) on the environment that runs the account. In the plugin's settings, enter a server name, the hub URL, and a separate **API key** for requests. Keep the management key in **Usage sources**.

In **Settings → Providers**, open the [Codex](providers-codex.md#connections-from-plugins) or [Claude Code](providers-claude.md#connections-from-plugins) account. Under **Setup → Connection**, select the server. Use the same hub URL in both places to see the hub's limits in threads. Select **Direct** to return to the account's own connection.

For Claude threads, [configure the hub to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

### Upgrade from plugin version 3.1

Version 3.1 reads hub limits in place of T3 Code. If you use those limits, update T3 Code to Nightly .600 or later before upgrading the plugin. When your source offers version 3.2 or later, update the plugin and restart T3 Code. The built-in reader uses your saved hubs and management keys.

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
