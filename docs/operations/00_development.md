# Development

## First checkout

Install the Node.js version in `engines.node` and the package manager pinned in the root manifest.

```sh
npm install --global "$(node -p 'require("./package.json").packageManager')"
```

On Windows, clone with long paths enabled so `.repos/` checks out cleanly:

```powershell
git clone -c core.longpaths=true https://github.com/ScriptedAlchemy/t3code.git
```

From the repository root:

```sh
pnpm i
pnpm run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Forge mirror (optional)

The example below is the **upstream** two-way mirror. Do not repoint a fork worktree to it. If a
checkout uses a mirror, inspect `git remote get-url origin` and use its forge tools. Fork PRs still
must target `ScriptedAlchemy/t3code`.

For [upstream’s mirror](https://source.tanstack.com/@pingdotgg/t3code), use `src` instead of `gh`.
Numbers can differ between forges: use the GitHub number in text that reaches GitHub.

## Running dev servers

- `pnpm run dev` (server + web), `pnpm run dev:desktop` (Electron), `pnpm run dev:server`, `pnpm run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `pnpm run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only the Rsbuild web server. The checkout needs the desktop frontend middleware in its Rsbuild config and a compatible desktop bridge and server API. Leave T3 Connect settings unset to inherit the desktop build’s public configuration. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags after the task name. Use `pnpm run dev --help` for options and `pnpm run dev --dry-run` to check the selected ports and base directory without starting a server. Read actual ports from the running server's `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Sharing:** `pnpm run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` with an Rsbuild watcher (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev; Rsbuild proxies `/api` and `/ws` single-origin.
- **Startup profiling:** `pnpm run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Dev state

Never serve from `~/.t3/userdata`. The [dev runner](../../scripts/dev-runner.ts) selects the home.
The [server](../../apps/server/src/config.ts) chooses the state directory inside it.
An isolated `--home-dir <home>` overrides both defaults and uses `<home>/userdata`. Only the linked worktree’s own `.t3` home seeds automatically.

- **Linked worktree** — the default `<worktree>/.t3/userdata` takes precedence over `T3CODE_HOME`. First start seeds an empty worktree from a read-only snapshot of the live database if it is at most 500 MiB. Use `--no-seed` or `T3CODE_DEV_SEED=0` to skip.
- **Plain clone or main checkout** — the default is `~/.t3/dev`. Passing `~/.t3/dev` as the home would add an extra directory.
- **Manual refresh** — follow [Protect the running app](../../AGENTS.md#protect-the-running-app). The [migration](../../apps/server/scripts/migrate-dev-db.ts) replaces the destination and needs room for the full snapshot before pruning. Its `--base-dir` and the runner's `--home-dir` must name the same isolated home.

### Measure history reads locally

Set `T3CODE_DEBUG_HISTORY_READS=1` in the **server process** environment and restart that server. For a managed service, put the line in `service.env` under its T3 home. Only the exact value `1` enables the probe. Unset it and restart to stop. Existing files remain on disk.

Each minute and on clean shutdown, the server appends one aggregate to `debug/history-reads.ndjson` next to the database, with up to three numbered backups at 4 MiB per file. The probe has no upload path. It keeps source thread IDs in memory for a batched read-only lookup. It writes no IDs, titles, search terms, commands, tool names or content.

- `requests` counts calls by route. `open` counts accepted client open signals and skips receipt replays and plain read marks. Windows, snapshots, history and work pages can load automatically.
- `groups` counts rows by route, item kind, source thread (root, fork or subagent), item age and thread inactivity. Both ages use last update time. Inherited rows count against their source. Tasks delegated from a linked environment count as subagents. If the thread changed after the first read in a group, inactivity is unknown.
- `outputs` counts command and tool rows with output present on detail requests, completed command subscriptions and exports. Completed command subscriptions include guest reads and count the text returned. Results can be clipped. Keep exports separate. Agent rows count after response limits, task result lookups count internal reads, and handoffs count selected rows before delivery.
- Check `droppedRows`, `lostIntervals`, missing time ranges and unknown groups before using a low count. The probe limits each batch to 4,096 distinct counter keys. It cannot see local cache hits, prove a person read an output, or establish that deletion is safe.

### Replay provider

`pnpm run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

Subagents and background shells only exist on ACP v2. To see them, add another local ACP agent in Settings → Providers with command `node` and arguments `apps/server/scripts/dev-replay-agent.ts --acp-v2` (absolute path), then pick its `Subagents` or `Background shell` model.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `pnpm run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `pnpm run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, lint and type check of the affected packages, nearby tests, and React Compiler coverage).
- Focused iteration: `pnpm exec rs test run <files>`, `pnpm run check <paths>`, `pnpm run knip:check`, `pnpm run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- `pnpm run check` is the one static check: format, lint, type errors and the Effect rules in Oxlint's type-aware pass, plus `astro check` for `apps/marketing`. Pass paths to check part of the workspace. Use the package script to load the Effect build of Oxlint. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

For a standalone web bundle report, run `RSDOCTOR=true pnpm --filter @t3tools/web run build`.
Open `apps/web/node_modules/.cache/rsdoctor/rsdoctor-report.html` locally. The report stays outside
the release build.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
pnpm run dist:desktop:dmg
pnpm run dist:desktop:linux
pnpm run dist:desktop:win
# Linux ARM64: pnpm run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `pnpm run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Packaged plugin defaults

To ship verified plugin defaults in a custom desktop build, set
`T3CODE_DESKTOP_PLUGIN_DEFAULTS` to a JSON object. The optional `provider` entry takes
`source` and `lockSha256` for a local provider distribution. Each entry in the optional
`features` array takes the same fields plus `kind`. Use `distribution` with
`pack-feature-plugin` output, or `companion` with a pinned `federation-artifacts.json`
distribution. Supply digests from your trusted release process.

The desktop and its native backend load the packaged defaults for each category
until a user activation exists for that category. Saving the first activation,
including by adding a plugin, replaces the entire packaged category. This also
replaces any packaged preview deny rules in the feature category. A disabled
activation still takes precedence.

CLI and Settings management show and act on user-installed records. Status,
disable, and rollback apply to those records. To opt out at launch, set
`T3CODE_PROVIDER_PLUGINS` or `T3CODE_FEATURE_PLUGINS` to an empty value for the
corresponding category. An explicit launch override takes precedence over
both user activations and packaged defaults. Vaults have no packaged defaults:
`T3CODE_SECRET_PROVIDER_PLUGINS` overrides those installed with `t3 plugins vault`.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the Linux CLI archive via `--wsl-runtime`; see [release runbook](./03_release.md#windows-payload-topology-and-update-validation). For signing and macOS passkeys, see [release](./03_release.md) and [Connect setup](./02_connect-setup.md#desktop-passkeys).
