# Fork desktop releases

A fork publishes its own desktop and CLI Nightlies with [`fork-release.yml`](../../.github/workflows/fork-release.yml). The [release runbook](./03_release.md) covers upstream's `release.yml`. The fork workflow does not deploy npm, mobile, the relay, or the hosted web app.

## Set up signing

Publishing fails without macOS signing. Windows installers are unsigned unless you configure [Azure Trusted Signing](./03_release.md#azure-trusted-signing-windows).

1. Register your own app identifier with Associated Domains. Another Apple team cannot register upstream's `com.t3tools.t3code`.
2. Create a Developer ID Application certificate and a provisioning profile for that identifier under the same team.
3. Add the [Apple signing secrets](./03_release.md#apple-signing-and-notarization-macos), using your own profile.
4. Set the `APPLE_TEAM_ID` and `MACOS_APP_ID` repository variables to match the profile.

## Publish a Nightly

Push to `main`, or run the workflow from `main` with `publish` enabled. It publishes a `v<version>-nightly.<date>.<run>` prerelease with macOS builds for Apple silicon and Windows and Linux builds for x64 and arm64. It then publishes the T3 API that plugins build against to GitHub Pages.

A running release finishes. Newer pushes replace the one pending run.

To test packaging without publishing, run the workflow from any branch with `publish` off. Enable `macos_arm64_only` to build only the signed Apple silicon installer.

## Recover a failed Nightly

[`fork-release-retry.yml`](../../.github/workflows/fork-release-retry.yml) reruns the unsuccessful jobs of a failed push release up to twice. It keeps retrying after that only when GitHub could not assign a hosted Mac. It does not retry a cancelled run, or a run whose commit is no longer the tip of `main`.

If the release was published but its update feed was not, rerun the failed jobs. The rerun repairs the feed only if the published files match the built files and no newer Nightly has shipped. Otherwise start a new run from `main`. Never delete the `update-feed` release.

## Verify and install

The workflow attests every release asset, including `SHA256SUMS`, and checks the attestation before it publishes. The release notes contain the command that verifies a download.

Install the first Nightly by hand on machines that run an older preview or source build, because those builds have no update feed. Later Nightlies arrive through the app's **Update** control on the Nightly channel. Switching channels does not move the app to upstream releases.

## Mac runners

In `ScriptedAlchemy/t3code`, the owner's pushes, manual runs, and pull requests from branches in the repository use the self-hosted `macbook-pro` runner for Apple silicon desktop builds. They also use it for the Mac jobs in [`ci.yml`](../../.github/workflows/ci.yml) and [`federated-desktop-targets.yml`](../../.github/workflows/federated-desktop-targets.yml). [`native-federation-build.yml`](../../.github/workflows/native-federation-build.yml) uses it only for the owner's manual runs. Other Mac jobs, including those for other people's pull requests and in other forks, use GitHub-hosted Macs.

Validation builds in [`release-desktop.yml`](../../.github/workflows/release-desktop.yml) must not receive signing credentials. The job checks for them after it starts on the Mac, and fails before it checks out any code if it finds them.
