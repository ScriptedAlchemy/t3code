# Updating T3 Code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

This fork's desktop and standalone CLI updates come from
[ScriptedAlchemy/t3code releases](https://github.com/ScriptedAlchemy/t3code/releases).
The fork currently publishes **Nightly** releases. Install the fork's desktop
app or bundled web app to get its client changes; the upstream hosted web app,
mobile store apps, and npm package follow separate releases.

## Update everything at once

On a machine that is always on (up about 22 hours a day for two of the last three days), the desktop app and the T3 Code background service download updates for their current track in advance. On other machines, such as laptops and new installs, updates download when you choose to update. Preparing an update leaves the app and server running. Choose when to install it, since restarting can interrupt work. Nightly builds can download several times a day. The desktop app also waits for you when Windows or NetworkManager marks the connection as metered.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline, manual-only, or already refused by the server's own check) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Switch between Stable and Nightly

Keep this fork on **Nightly** unless a release exists on the track you want.
Switching tracks searches this fork's release repository; it does not switch
the installation to upstream T3 Code. If a track has no release, the dialog
reports that it is unavailable.

In the desktop app, change **Settings → About → Update track**. T3 Code shows each
connected machine it will move and each one it skips, then moves them in one
step. Remote servers install the latest release on the new track. Remote desktop
apps reinstall on the new track. This app reinstalls last. Your threads,
settings, and data stay.

- Moving a background service to an older Stable release requires running `t3 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older T3 Code versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  T3 Code on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                             |
| **Copy update command**    | Run the command on the named host to update the detected global npm install or installed `t3` command, then restart the server with your usual options.                                         |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `t3` command.                       |

On the host, run:

```sh
t3 update <client-version>
```

Replace `<client-version>` with a fork release version shown in the notice. The command
asks before restarting the background service; if you decline, run
`t3 service restart` when you are ready. For a server you started by hand,
stop it and start it again afterwards with your usual options such as `--host`
or `--tailscale-serve`.

If you decline the restart for a background service installed by an older
release, the service can stay down after a crash or reboot until you run
`t3 service restart`.

The npm update and relaunch actions apply to upstream npm installations.
This fork does not publish `t3` to npm: use its
[standalone installer](./install.md#command-line), or pull and rebuild a source
checkout. Running `npx t3@<version>` selects upstream. For upstream Nix or AUR installs, use your package manager.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Retry the offered action once.
2. Check that you updated the server's machine, not only the device you are using.
3. For a command-line server, stop it and relaunch the exact version shown in the notice.

Only one server can use a T3 home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

### The app asks you to run `t3 update --yes` on the server machine

A background service that an older version last started can roll an update back
when its database upgrade takes long. After an earlier timeout, or with a large
database, the server refuses the update from the app and keeps running. Update
once on the server's machine instead, in a terminal outside T3 Code, because
stopping the service closes T3 Code's terminals. This way has no time limit but
makes no backup, and the server is down until the upgrade ends. On Linux:

1. Stop the service with `systemctl --user stop t3code`.
2. Copy the database file that the message names, with any `-wal` and `-shm`
   files beside it. For the default T3 home, run
   `mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/`.
   Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
3. Run the command from the message. Add `--base-dir <T3 home>` if the service
   uses a T3 home other than `~/.t3`. The command returns right away while the
   service finishes the upgrade; follow "Upgrading database (N of M)" in
   `userdata/logs/boot-service.log` in that T3 home.

If the upgrade is interrupted, finished steps are kept and only the interrupted
one starts over. Later updates can run from the app again.

### Update refused: old service launcher

An app update replaces the server process, but an older background service launcher keeps running until the service restarts. Launchers from before `0.1.17-nightly.20261217.6373` (or launchers whose version cannot be verified) can damage the database if an update rolls back, so T3 Code refuses the remote update and leaves everything running unchanged.

#### If the error gives a `t3 service restart` command

Your service definition already points to a safe launcher, and only the old launcher process is still running. Run the `t3 service restart` command from the error on the server machine (keeping its `--base-dir` flag if shown), wait for the server to reconnect, and update from the app again. You do not need the manual steps below.

#### Manual update on the server

Use these steps when a restart is not enough or the running launcher could not be verified.

> **Warning:** This manual update path makes **no automatic database backup**. Do not skip the backup step below.

First, identify the T3 home directory (`<T3 home>`) and database path for the service:

- The default T3 home is `~/.t3` on Linux/macOS and `%USERPROFILE%\.t3` on Windows (`$HOME\.t3` in PowerShell).
- If the service uses a custom home, run `t3 service status` or inspect the installed service definition:
  - **Linux**: Check `T3CODE_HOME` in `systemctl --user cat t3code.service` (`~/.config/systemd/user/t3code.service`).
  - **macOS**: Check `T3CODE_HOME` in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`.
  - **Windows**: Check the `--base-dir` argument in the `t3code-<domain>-<user>` task's action in Task Scheduler.
- The database is `<T3 home>/userdata/statev2.sqlite` (versions before `0.1.0` use `state.sqlite`).

Then follow these steps in order:

1. **Disconnect all T3 Code SSH environments for this home** on every desktop before stopping the service. Keep them disconnected on every desktop until recovery is complete, so a desktop SSH environment does not reconnect and start another server against the same database while the service is stopped. Regular SSH terminals can stay open.
2. **Stop the running service** while keeping its service definition installed:
   - If you started `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - **Linux**: Run `systemctl --user stop t3code.service`. Keep the unit installed.
   - **macOS**: Run `launchctl bootout gui/$(id -u)/com.t3tools.t3code.service`. Keep the plist (`~/Library/LaunchAgents/com.t3tools.t3code.service.plist`).
   - **Windows**: Open Task Scheduler, find the `t3code-<domain>-<user>` task (for `%USERDOMAIN%` and `%USERNAME%`), **disable** it, and then **End** it. Keep the task.
3. **Wait for both the launcher and server processes to exit completely** before touching the database:
   - **Linux**: Confirm `systemctl --user status t3code.service` shows the service is inactive with no running processes.
   - **macOS**: Confirm `launchctl print gui/$(id -u)/com.t3tools.t3code.service` reports that the service could not be found (plain `bootout` can return before shutdown finishes).
   - **Windows**: Confirm the task shows Ready/Disabled in Task Scheduler and no `t3.exe` process for this home is still running.
4. **Copy the database with its `-wal` and `-shm` files** (this path makes no automatic backup):
   - **Linux / macOS** (replace `~/.t3` with your `<T3 home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```sh
     mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/
     ```
   - **Windows (PowerShell)** (replace `$HOME\.t3` with your `<T3 home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```powershell
     New-Item -ItemType Directory "$HOME\t3-backup" -ErrorAction Stop | Out-Null
     Copy-Item "$HOME\.t3\userdata\statev2.sqlite*" "$HOME\t3-backup\" -ErrorAction Stop
     ```
   Use a new backup directory name if `t3-backup` already exists so you never overwrite an earlier backup or mix `-wal` files from different runs. Verify that the main database file and any `-wal` and `-shm` files beside it were copied.
5. **Run the update in a fresh terminal outside T3 Code** (a fresh PowerShell window on Windows):
   - **Linux / macOS**:
     ```sh
     t3 update --yes --base-dir ~/.t3
     ```
   - **Windows (PowerShell)**:
     ```powershell
     t3 update --yes --base-dir "$HOME\.t3"
     ```
   Replace `~/.t3` / `$HOME\.t3` with your `<T3 home>` so an outside shell's `T3CODE_HOME` cannot redirect the update. Pass `--channel nightly` if this host tracks Nightly, or pass an exact release (`t3 update <version> --yes --base-dir <T3 home>`).
6. **Check and repair the service**: With the updated `t3` CLI and the same `--base-dir`, check `t3 service status --base-dir <T3 home>`. If the service is stopped, disabled, or missing (including on Windows after disabling the Task Scheduler task), run `t3 service install --base-dir <T3 home>`. Once the service is running again, you can reconnect the T3 Code SSH environments from step 1.

### macOS app does not reopen after an update

Older versions renamed the app when its label or track changed, such as from
**T3 Code (Alpha)** to **T3 Code (Beta)**, without reopening it. Open T3 Code
from Applications. For the Beta app you can also run:

```sh
open "/Applications/T3 Code (Beta).app"
```

If an old Dock shortcut no longer opens the app, remove it and add the app from
Applications again.

## If the desktop app does not start

If the desktop app's server keeps failing at startup, T3 Code shows a "T3 Code
could not start" window instead of the app. If a newer version is available,
choose **Update** to install it. If the window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Use **Copy
details** to include the error in a bug report.

## Release sources and package registries

Each fork server checks T3 Code releases and their database compatibility
metadata from this fork's GitHub releases. The server needs access to GitHub
and the release assets; changing npm's registry does not change which T3 Code
builds are offered. Older releases without compatibility metadata cannot be
used for a cross-track switch until the target release's compatibility is known.

Providers installed with npm still check through the server's npm, using its
configured registry, authentication, and proxy settings. Providers installed
with Homebrew or pnpm check through those tools. Configure these package
managers on the server's machine. If its npm registry cannot be reached, the
provider's update check fails rather than trying the public registry instead.
Machines without npm check the public npm registry directly for those providers.

## Update providers

Open **Settings → Providers** and click **Update** on a provider or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** (**Automatic updates** on mobile) in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

On mobile, **Settings → Environments** shows which connected environments are behind. Choose **Update all** to update them together or open one to update it individually. A provider's own page in **Settings → Providers** can also install a recommended version and copy the update command, and **Update all** at the top of **Providers** updates every provider that is behind on the environments you have selected. It leaves out environments you can only view and installations T3 Code can't update itself, and it is hidden while a project is selected.

The App Store and Google Play apps follow upstream releases. Those apps can also
download updates in the background and apply them when you next leave the app.
It saves drafts and queued messages before restarting. If you keep the app open
for a long time, it may ask to install immediately; choosing **Later** leaves the
update queued for the next suitable moment.

This fork does not publish those store or over-the-air updates. If you built the
fork's mobile app from source, rebuild it from the updated checkout to receive
its native client changes. Fork builds disable over-the-air updates by default.
To opt into your own Expo project's updates, configure its project and owner and
explicitly enable updates when building; see [Mobile app setup](./install.md#mobile-app).
