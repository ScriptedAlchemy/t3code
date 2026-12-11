<p align="center">
  <img src="./assets/prod/logo.svg" width="44" height="60" alt="Pink Code logo" />
</p>

<h1 align="center">Pink Code</h1>

<p align="center">A control plane for coding agents.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/naftpink/t3code/issues">Issues</a>
</p>

> **Pink Code is an unofficial fork based on the T3 Code source code.** It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. The official project is [T3 Code](https://github.com/pingdotgg/t3code).

This is **naftpink's fork** of [ScriptedAlchemy's fork](https://github.com/ScriptedAlchemy/t3code) of T3 Code. It tracks ScriptedAlchemy's `main` and adds, on its own branch:

- a **Discord bridge** that starts, steers and approves agent threads from Discord, with each provider speaking as its own bot (in progress; see `apps/discord-bridge` once it lands);
- a native **DeepSeek provider** that drives DeepSeek Harness (`dsh`) over ACP and shows your account balance; see [DeepSeek](./docs/user/providers-deepseek.md).

Everything else is ScriptedAlchemy's and T3 Tools' work, under the MIT license of the original project. The documentation and source still use the original names; release builds are renamed to Pink Code.

Pink Code runs the coding agents on your machine and gives them one fast interface. It works with Claude Code, Codex, Cursor, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent.

## What you get

- **Your subscriptions.** Pink Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop and web.** One server, and every client shows the same threads.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md), a service run by T3 Tools.
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.

## Install

### Desktop app

Download your platform's build from [this fork's releases](https://github.com/naftpink/t3code/releases). Releases are Nightly prereleases, and the installers are not signed:

- **Windows (x64):** run the `.exe`. If SmartScreen blocks it, choose **More info**, then **Run anyway**.
- **macOS:** copy the app from the `.dmg` to Applications, then run the command below. The Mac app cannot update itself, so repeat this for each new release.

  ```bash
  xattr -dr com.apple.quarantine "/Applications/Pink Code (Nightly).app"
  ```

- **Linux:** make the `.AppImage` executable, then run it.

Pink Code uses the same `~/.t3` data folder as T3 Code, so your threads and settings carry over. Do not run both apps at once.

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://raw.githubusercontent.com/naftpink/t3code/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/naftpink/t3code/main/scripts/install.ps1 | iex
```

The installer defaults to this fork's Nightly channel. `t3 update` moves to a newer fork release.

This fork does not publish the `t3` npm package. `npx t3@latest` and `npx t3@nightly` run upstream builds.

### Phone

This fork does not publish a mobile app. T3 Tools' [iOS app](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) and [Android app](https://play.google.com/store/apps/details?id=com.t3tools.t3code) can connect to a Pink Code server when their protocol version is compatible, but they do not show this fork's client screens. Follow [remote access](./docs/user/remote-access.md) to connect one to your computer.

### Sign in to an agent

Pink Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

Report problems in [this fork's issues](https://github.com/naftpink/t3code/issues). Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
