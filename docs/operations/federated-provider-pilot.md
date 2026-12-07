# Federated Grok Build provider pilot

This opt-in experiment loads the existing Grok Build server driver and client definition (provider ID: `cursor`) from real Module Federation artifacts. Run it from an isolated development checkout with the repository's pinned toolchain; see [development setup](./00_development.md).

The host keeps its existing provider interfaces, instance scopes, settings, and transport. This coordinated build is a test of the loading boundary, not a compatibility promise for independently versioned plugins. Build the host and both remotes from the same revision.

## Build and start

Install dependencies with `vp install`, then build the two remote containers and stage the browser assets:

```sh
vp run --filter @t3tools/provider-cursor build:federation
vp run --filter @t3tools/provider-cursor stage:federation
```

In one terminal, serve the Node artifact. Keep this process running before starting T3:

```sh
vp run --filter @t3tools/provider-cursor serve:federation
```

The helper listens on `127.0.0.1:3101`. An optional positional port selects another port. It serves only the built Node artifact directory and stops with Ctrl-C.

In another terminal, check the actual Node remote without starting a provider CLI or using a provider account:

```sh
vp run --filter t3 check:federation:grok \
  --entry http://127.0.0.1:3101/mf-manifest.json
```

Then start T3 with a fresh development home:

```sh
T3CODE_GROK_NODE_REMOTE=http://127.0.0.1:3101/mf-manifest.json \
VITE_T3CODE_GROK_CLIENT_REMOTE=/federation/grok/mf-manifest.json \
vp run dev --home-dir /tmp/t3-federation-pilot
```

Use a new directory name if that development home already contains data. Do not point this experiment at the live installed application's data directory. The web URL is printed by the development runner; the browser manifest resolves against that application's origin.

Check the server's federated-Grok startup message and the browser's requests for `/federation/grok/mf-manifest.json`, its remote entry, and its chunks. In Settings, Grok should occupy its usual position and retain its existing configuration form. A real Grok conversation still requires ordinary Grok Build SDK authentication.

## Why there are two artifacts

The Node container exposes `CursorDriver`; the browser container exposes `cursorClient`. They have different targets and sharing requirements. The hosts use the runtime's `createInstance` and `loadRemote` APIs, while Rslib and the Module Federation build plugin produce the actual containers and manifests.

The Node artifact must be available independently of T3's startup: serving it from an HTTP listener that T3 acquires only after loading providers would create a startup cycle. The browser artifact is copied under `apps/web/public/federation/grok` so the web app and Electron can request executable code from their own origin. Keep the complete generated subtree together; manifests and chunk paths are relative to it. Staged files are generated and ignored by Git.

The existing Effect services are supplied by the host. Module Federation shares the selected runtime and service modules; it does not create new Effect services or change provider lifetime ownership. Service lookup uses Effect's existing string keys. The artifact check separately verifies host module provisioning and resolution of a supplied host service.

## Failure checks and changes

With both variables absent, the ordinary built-in Grok path remains active. With a configured remote that fails to load or exports invalid data, that host omits Grok and continues startup. It does not silently substitute bundled Grok. Explicit saved provider-instance settings and retained usage history survive the unavailable interval. A loading deadline prevents startup from waiting indefinitely; a late result cannot publish a replacement catalog. The deadline does not undo module evaluation, so this pilot expects trusted exports that acquire resources through the existing provider instance scope.

The server and browser settings are independent in this pilot. Set both for the full experiment; a mixed configuration or failure can leave Grok available on only one side. There is no discovery or cross-side compatibility handshake yet.

To exercise failure handling, stop the artifact server and restart T3, or configure a missing manifest path. Confirm the warning, other providers' availability, and retained Grok settings. Restore the artifact and restart to re-enable it. There is no hot replacement: after rebuilding, stage the browser artifacts again and restart the application. The browser setting is captured by the Vite configuration, including production builds.

## Automated verification

[The pilot workflow](../../.github/workflows/federated-provider-pilot.yml) has two jobs. The first typechecks the four affected packages one at a time, builds both artifacts, stages the browser subtree, runs the focused catalog, usage-retention and bootstrap tests, and loads both actual remotes. Its Node check validates the driver's default configuration and host service identity, and checks that the disabled driver reaches the host in an isolated scope. Guards prevent SDK loading, session creation, CLI spawning, and provider HTTP calls.

The second job uses the normal Linux release packager to build an unsigned application directory with its actual archive and native dependencies. It opens a copied historical database in an isolated home, checks browser manifest/entry/chunk delivery through `t3code://app` under the desktop CSP, opens the existing Grok settings form, and verifies successful catalog loading and provider construction in the bundled server's structured trace. A second launch points the Node loader at a missing manifest and verifies that the application still opens the seeded thread without constructing Grok. The browser artifact remains available in that case, exercising the pilot's independently configured sides. Screenshots and loading evidence are uploaded with the workflow run.

To run the actual browser artifact check locally, build and stage the browser artifact as above, then install Chromium from the repository root:

```sh
node apps/web/node_modules/playwright/cli.js install --with-deps --only-shell chromium
```

From `apps/web`, run the dedicated configuration:

```sh
vp test run --config test/federation.vite.config.ts
```

This check uses the real browser loader and staged manifest, remote entry, and chunks. It verifies that the remote replaces bundled Grok, preserves the other providers and their order, and supplies a settings schema that the host can decode and inspect. Only this explicit configuration selects the artifact test; ordinary web tests do not require a federation build.

The dedicated Chromium check covers HTTP delivery. The packaged job covers the bundled Node server and Linux Electron application; the standalone SEA executable, macOS, Windows and native/Expo targets still need their own runtime evidence.

This pilot loads browser provider metadata. A remote React view, component composition and typed application hooks require separate validation. It does not provide third-party code isolation, installation/update management, or compatibility across independently released T3 versions.
