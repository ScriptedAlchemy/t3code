<p align="center">
  <a href="https://t3.codes">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="T3 Code logo" />
  </a>
</p>

<h1 align="center">T3 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://github.com/ScriptedAlchemy/t3code/releases"><strong>Download</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Discord</a>
</p>

<p align="center">
  <a href="https://t3.codes">
    <img src="./.github/readme/hero.webp" width="100%" alt="T3 Code on desktop with a finished Claude thread, next to the phone app asking to approve a command from Codex" />
  </a>
</p>

This repository is the **ScriptedAlchemy fork** of [T3 Code](https://github.com/pingdotgg/t3code). The fork's [Nightly releases](https://github.com/ScriptedAlchemy/t3code/releases) include the desktop app and the standalone `t3` CLI with its bundled web app. Install these builds to use this fork's features. The upstream hosted web app, mobile store apps, npm package, and community packages are separate distributions; see [Upstream distributions](#upstream-distributions).

T3 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

Use your existing agent subscription or API key. T3 Code is free and open source.

## Install

### Desktop app

Install the desktop app for your platform from the fork's [GitHub Releases](https://github.com/ScriptedAlchemy/t3code/releases). Keep its update track on **Nightly**, which is the track this fork currently publishes. See the [installation guide](./docs/user/install.md#desktop-app) for Linux packages and WSL.

### Command line

This installs the `t3` command. Run `t3` to start the server and open the web app.

```bash
curl -fsSL https://raw.githubusercontent.com/ScriptedAlchemy/t3code/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/ScriptedAlchemy/t3code/main/scripts/install.ps1 | iex
```

The installer defaults to this fork's Nightly channel. `t3 update` moves to a newer fork release.

This fork does not publish the `t3` npm package. `npx t3@latest` and `npx t3@nightly` run upstream builds.

### Sign in to an agent

On the machine with your code, choose **Set up** on the Welcome page or open [Settings → Providers](./docs/user/install.md#providers). Sign in to one agent, open a folder and start a [new thread](./docs/user/thread-sidebar.md).

### Upstream distributions

The [hosted web app](https://app.t3.codes), [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824), [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code), and [community packages](./docs/user/install.md#upstream-package-managers) are upstream releases. They can connect to a compatible fork server, but do not include its client changes. For fork UI, use the fork's desktop or bundled web app, or build the native apps from this repository. See [remote access](./docs/user/remote-access.md) to connect.

## Documentation

[All user guides](./docs/user/README.md#documentation-index) · [Permissions](./docs/user/permission-modes.md) · [Source control](./docs/user/source-control.md) · [Outside agents](./docs/user/outside-agents.md) · [FAQ](./docs/user/faq.md) · [Contributor docs](./docs/README.md#working-on-t3-code)

## Contributing

We have limited review capacity. Small, focused fixes are the most likely to be merged. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.
- Get help in [Discord](https://discord.gg/jn4EGJjrvv).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using our name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
