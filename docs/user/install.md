# Install T3 Code

Install the **ScriptedAlchemy fork** on the computer with your code: [download its Nightly desktop app](https://github.com/ScriptedAlchemy/t3code/releases) or install the CLI below. Upstream store apps, `app.t3.codes`, and third-party packages are separate distributions. For local use, choose **Skip for now** at T3 Connect sign-in. On the Welcome page choose **Set up** for one [provider](#providers), install it if needed and sign in. Choose **Start**, open a folder and select [New thread](./thread-sidebar.md#start-a-thread).

## Command line

Install the `t3` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/ScriptedAlchemy/t3code/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/ScriptedAlchemy/t3code/main/scripts/install.ps1 | iex
```

The installer defaults to Nightly. Set `T3CODE_VERSION=<ver>` to pin a fork release, or set `T3CODE_CHANNEL` to choose another track if it is published. On macOS and Linux, if the desktop app already set up a newer `t3`, the script keeps it unless you set one of these. A `t3` installed by another tool is left alone. This fork does not publish `t3` to npm: `npx t3@latest` and `npx t3@nightly` run upstream.

Run `t3` to open the web app, `t3 serve` for a headless server or [`t3 up`](./remote-access.md) for remote access. If a server already owns this data directory, use `t3 pair` to connect. See the [CLI reference](./cli.md).

### Intel Macs

Use the [fork desktop app](https://github.com/ScriptedAlchemy/t3code/releases). There is no standalone `t3` binary for Intel Macs. To run a server from source, [set up Node and pnpm](../operations/00_development.md#first-checkout), then run:

```sh
git clone https://github.com/ScriptedAlchemy/t3code
cd t3code && pnpm i && pnpm run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download your platform’s build from the fork’s [GitHub releases](https://github.com/ScriptedAlchemy/t3code/releases). Keep **Settings → About → Update track** on **Nightly**, the track this fork publishes.

- **Ubuntu and Debian**: Download the fork’s `.deb` and run `sudo apt install ./T3-Code-*.deb`. The desktop updater needs a password prompt; otherwise download and install the newer `.deb` the same way.
- **Linux AppImage**: Make the downloaded file executable and run it directly. Use the package for your architecture (`x86_64`/`amd64` or `arm64`). Extracted copies cannot update themselves.

### Upstream package managers

The packages below distribute upstream T3 Code and do not include this fork's
additions. They remain useful if you intend to install upstream:

| Platform           | Install                                                      |
| ------------------ | ------------------------------------------------------------ |
| Windows            | `winget install T3Tools.T3Code`                              |
| Windows (Scoop)    | `scoop install extras/t3code`                                |
| macOS              | `brew install --cask t3-code`                                |
| Arch Linux         | `yay -S t3code-bin`                                          |
| Arch Linux nightly | `yay -S t3code-nightly-bin`                                  |
| Nix                | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code` |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

Update Arch packages with `yay -Syu`. On NixOS or Home Manager, add `pkgs.t3code` to `environment.systemPackages` or `home.packages`. Use Nix to update the app and bundled `t3`, not the in-app updater.

### The `t3` command

The desktop app bundles `t3` and sets it up on first launch (manage anytime under **Settings → About → t3 command**). Use **Add to PATH** if needed, then open a new terminal. An existing npm installation stays in place and runs upstream.

- **Open a folder in the running desktop app**: Run `t3 app` (or `t3 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). T3 Code manages its own server runtime inside WSL automatically. With **WSL only** on, the `t3` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

The [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) and [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code) apps are upstream builds. They can connect to a compatible fork server via [remote access](./remote-access.md), but they do not include the fork’s client UI. Neither does `app.t3.codes`. Use the fork desktop or bundled web app, or build the native client from this repository.

This fork does not publish store builds or over-the-air updates. Fork builds keep their bundled client by default. To publish and receive OTA updates from your own Expo project, set `T3CODE_MOBILE_EAS_PROJECT_ID` and `T3CODE_MOBILE_EAS_OWNER` to that project and build with `T3CODE_MOBILE_UPDATES_ENABLED=1`. Enabling updates without changing the project opts into the upstream Expo feed.

If mobile crashes on startup, open **Settings → Diagnostics** on the next successful launch. Review the crash details before sharing them.

## Providers

In **Settings → Providers**, select the machine running your agents. Choose **Add provider** for another account. If the service can't find a working CLI, set **Command** to its absolute path on that machine. For plugin-provided connections, see [Claude](./providers-claude.md#connections-from-plugins) or [Codex](./providers-codex.md#connections-from-plugins).

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

### Provider check timeouts

If a working CLI times out, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` on the server or in [`service.env`](./background-service.md#configure-the-service-environment) and restart. Replace `CODEX` with `CLAUDE`, `CURSOR` (Grok Build), `ANTIGRAVITY`, `KIRO`, `FX`, `PI`, `MUSE`, `OPENCODE`, `COPILOT` or `ACP_REGISTRY`.

## Import projects and conversations

Open **Settings → Projects → Import projects and their threads** on the right environment, or **Settings → About → Welcome page → Open**. Choose **Review all** for Claude Code, Codex and Pi sessions active in the last 30 days. Enable Pi under **Add more agents** first. For your home, Downloads or temp directory, add the folder as a project first.

Repeat for more than 100 conversations or 4 GiB per project. Import skips duplicates and inactive sessions older than 30 days. It also skips sessions over 4 GiB, 100,000 records or 32 MiB of retained history. Imported threads keep the first prompt and recent messages (200 total), omitting attachments and tool activity. For an old T3 database, see [V1 recovery](./updating.md#recover-v1-threads).
