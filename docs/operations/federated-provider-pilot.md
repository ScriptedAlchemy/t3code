# Provider contribution and federation pilot

This opt-in experiment selects provider plugins through one release descriptor shared by the Node host and browser build. It includes the existing Grok Build provider (`cursor`) and an independent `federationFixture` driver that is absent from the built-in catalog. Run it from an isolated development checkout using the [pinned development toolchain](./00_development.md).

A plugin contributes through the public `@t3tools/plugin-api/server` and `/client` types. The host retains provider instances, scopes, settings, RPC, and the Effect runtime. API version `1` currently requires the exact host Effect version; build the host and both artifacts from the same revision. The release descriptor establishes a coordinated selection, not a promise of compatibility across arbitrary T3 releases.

## Build and select both sides

Install dependencies with `vp install`, then build the Node and browser containers and stage both complete browser subtrees:

```sh
vp run --concurrency-limit 1 --filter @t3tools/provider-cursor --filter @t3tools/provider-fixture build:federation
vp run --filter @t3tools/provider-cursor --filter @t3tools/provider-fixture stage:federation
```

In separate terminals, keep the independent Node artifact servers running before starting T3:

```sh
vp run --filter @t3tools/provider-cursor serve:federation
```

```sh
vp run --filter @t3tools/provider-fixture serve:federation
```

They bind loopback ports `3101` and `3102`. Both accept a positional port override and serve only their built Node artifact directory. The browser subtrees are copied under `apps/web/public/federation/grok` and `/fixture`, then delivered by the application origin. Preserve the entire generated subtree; manifests and chunk names are relative to it. Staged artifacts are ignored by Git.

Generate the same selection used by the packaged checks and start with an isolated development home:

```sh
export T3CODE_PROVIDER_PLUGINS="$(node scripts/provider-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-provider-plugin-pilot
```

Use a new directory name if that home already contains data. The selection is read by the server at startup and captured by the Rsbuild configuration at build or development-server startup. The browser uses the derived `VITE_T3CODE_PROVIDER_PLUGINS` value; operators configure the common `T3CODE_PROVIDER_PLUGINS` input.

To update an earlier Grok Build-only pilot checkout, rebuild and stage its Node and browser artifacts with the updated host, remove the previous Grok-specific environment settings, and keep just the `t3/builtin` entry in the selection. The provider instance ID and saved settings stay the same.

The generated selection contains two entries:

| Plugin and release                     | Contribution                                     | Node entry                               | Browser entry                          |
| -------------------------------------- | ------------------------------------------------ | ---------------------------------------- | -------------------------------------- |
| `t3/builtin` / `grok-build-v1`         | Grok Build (`cursor`), exposed as `./plugin`     | `http://127.0.0.1:3101/mf-manifest.json` | `/federation/grok/mf-manifest.json`    |
| `t3/reference-provider` / `fixture-v1` | New `federationFixture`, exposed as `./provider` | `http://127.0.0.1:3102/mf-manifest.json` | `/federation/fixture/mf-manifest.json` |

Each release declares its plugin ID, release ID, host API version, exact Effect version, ordered local provider declarations, and both target artifacts. The exported `providerPlugin` envelope repeats the identity, declares `target: "node"` or `"web"`, and supplies the driver or client definition for each declared local provider. The generic loader validates these declarations before publishing the contribution. A plugin cannot claim a built-in driver slot unless it uses the reserved built-in owner, and a different plugin cannot take an already owned provider ID.

In Settings → Providers → Add provider, expand the provider list and choose **Federation fixture**. It has an Endpoint, Model, and Account note form supplied by the remote client schema. Save an account with a recognizable name and configuration. The fixture publishes its configured model and resolves the host's `ProviderHost` service; it is a conformance provider without chat sessions or text generation. Grok Build still requires its usual sign-in for an actual conversation. Historical Grok ACP threads remain readable; this release does not reactivate the retired driver.

## Availability, saved accounts, and release changes

The server reports selected plugin identities and availability in the initial server configuration. The client compares that announcement with its loaded browser release for each connected environment, including subsequent provider updates. A mismatch parks the provider and reports **“The client and device need the same provider plugin release.”** A selected server artifact that is missing or invalid reports **“This provider's plugin is unavailable on this device.”** Other providers and existing threads remain available.

An incompatible account stays visible with its existing instance ID, display name, and configuration. Its remote settings schema is hidden, its controls are disabled, and the Add provider dialog excludes that provider until the releases agree. Existing account configuration is not rewritten to match a missing or incompatible schema. Provider ownership survives removal from the selection so another plugin cannot silently reinterpret a saved provider ID after a restart.

To exercise the unavailable interval, set the fixture selection's `enabled` field to `false`, stop its artifact server, or change its Node manifest entry to a nonexistent path, then restart. Save an unrelated setting while it is unavailable. Restore the descriptor and artifact, rebuild or restart the browser as appropriate, and restart the server. The saved account and model should become usable again with their original values. To exercise the handshake, leave the browser build on `fixture-v1` and select server `releaseId: "fixture-v2"` with Node `expose: "./provider-v2"`. The separately exposed second Node release must load successfully, while the browser retains the account and prevents editing it.

There is no hot replacement. A new selection requires a server restart and a corresponding browser build or development-server restart. Each load has a deadline, and an artifact that misses that deadline cannot later publish a contribution. Module evaluation itself is not rolled back; plugins are trusted code and must acquire resources through the provider instance scope.

## Automated verification

[The workflow](../../.github/workflows/federated-provider-pilot.yml) runs on PRs targeting `original-base` and the stacked plugin branches listed in its trigger configuration, including changes to the public API, fixtures, registries, persistence, shared client commands, handshake, and packaged checks.

The first job typechecks affected packages, builds and stages both producers, and runs focused compatibility, ownership, server registry, usage, client registry, and bootstrap tests. Its real Chromium checks load manifests, entries, and chunks through the normal browser loader. The fixture check proves the provider is absent before loading, registers its new ID, and gives the host a schema it can decode. The Grok check continues to cover replacing an existing contribution.

The standalone fixture checker serves the actual Node build on an owned ephemeral port and calls the production generic loader:

```sh
node apps/server/scripts/check-provider-federation.ts
```

It creates an account through the real persisted settings service, then starts fresh settings and registry scopes against the same on-disk home in five states: selected, disabled, missing, valid Node release v2, and restored v1. Each phase verifies the saved instance ID and complete configuration, including an environment value, while unrelated settings are written. Available phases construct the independently loaded driver, read the configured model, and verify that its maintenance path came from the supplied host `ProviderHost` service. The v2 phase also proves that the second Node expose is valid before the packaged browser mismatch check uses it. The checker needs no provider account, CLI, or model API.

The existing Grok Build artifact checker remains available while the Grok artifact server is running:

```sh
vp run --filter t3 check:federation:grok \
  --entry http://127.0.0.1:3101/mf-manifest.json
```

It loads the selected release through the Node host and verifies host service identity, the remote schema, and maintenance resolution through Node built-ins. It does not sign in or make a provider request.

For the actual browser artifact checks, install Chromium once and run the explicit test configuration:

```sh
node apps/web/node_modules/playwright/cli.js install --with-deps --only-shell chromium
cd apps/web
vp test run --config test/federation.vite.config.ts
```

Ordinary web tests do not require a federation build. The explicit configuration checks both real producers after staging their artifacts.

### Packaged desktop evidence

The second workflow job uses the normal Linux release packager to build one unsigned application directory with both browser plugin releases selected. It uses the actual application archive and native dependencies, and runs four isolated launches:

1. Grok available on both sides.
2. Grok's Node manifest missing while the fixture remains available.
3. The new fixture available on both sides.
4. Valid fixture Node release `fixture-v2` against browser release `fixture-v1`, while Grok remains available.

Every launch opens a copied historical thread database, confirms the seeded thread renders, requests the selected browser manifest/entry/chunks through `t3code://app`, and checks the desktop script policy retains `self` without `unsafe-eval`. It opens the existing saved account in Settings and checks the supplied fields and saved values, or checks the unavailable reason, disabled controls, and omitted schema. The Add provider dialog must offer matching contributions and exclude unavailable ones. Structured server spans prove that available releases construct their driver and a missing artifact does not. The mismatch launch requires successful loading and driver construction for server v2, proving the client guard handles two valid but different releases. The other selected provider must construct successfully in every launch.

Screenshots of the saved account and the available Add flow, plus JSON asset, settings, and server-trace evidence, are uploaded as `federated-provider-packaged-linux`. The smoke modes are `--federated-grok`, `--federated-grok --grok-server-unavailable`, `--federated-provider-fixture`, and `--federated-provider-fixture --provider-release-mismatch`. The smoke helper owns the fixture artifact server on port `3102`; keep the Grok server on port `3101` running separately.

## Composer UI composition

The two optional UI fixtures use the existing public API package and independently built web artifacts. They do not claim a provider ID or need a Node artifact. Build and select them before starting or rebuilding the web app:

```sh
vp run --concurrency-limit 1 --filter @t3tools/plugin-composer-layout --filter @t3tools/plugin-draft-action --filter @t3tools/plugin-browser-action --filter @t3tools/plugin-follow build:federation
node scripts/stage-composer-federation.ts
export T3CODE_UI_PLUGINS="$(node scripts/composer-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-composer-plugin-pilot
```

This selects the layout's `compact` replacement and `frame` decorator together with an independent draft action. In an editable composer, **Insert fixture draft** changes the existing host draft. Adding `[fixture-block]` demonstrates a rejected submission; removing it restores the normal send path. Adding `[fixture-crash]` deliberately fails the decorator, retaining the host draft, attachments, primary controls, and the other plugin's validator.

Only the auxiliary footer is replaceable in this slice. Send, Stop, pending-question behavior, editor state, and authorization remain in the host. The public parts carry existing auxiliary controls and a toolbar slot; replacement declarations must include both. This is a contract for trusted React code, not inspection or isolation of arbitrary output. The exact React version and UI API version are checked before loading; the producers consume the host's actual React, JSX runtime, and public controller context without a bundled fallback. Build host and artifacts from the same revision.

A plugin mounted under T3’s router can import `Link` or `useRouter` from `@tanstack/react-router`. An external producer can configure the Federation share directly, using the exact version of its router dependency:

```js
const key = "@tanstack/react-router";
const routerShare = {
  singleton: true,
  strictVersion: true,
  requiredVersion: routerVersion,
  import: false,
  shareKey: key,
};
const shared = {
  ...reactShares,
  [key]: routerShare,
  [fileURLToPath(import.meta.resolve(key))]: routerShare,
};
```

A plugin that uses T3’s translation provider can declare a separate share for `gt-react` at its exact version. The workspace fixtures can use the [producer helper](../../packages/plugin-api/src/uiSharing.ts) to build these entries.

`composer.intent.validate` is a synchronous admission hook for a new client draft, including a queued draft or captured dictation completion after navigation. Missing required validators, thrown errors, and asynchronous results reject that draft without clearing it. It does not govern empty-draft Resume, already queued work, pending-question answers, or server authorization. A baked UI selection changes only with a browser rebuild or development-server restart; a deployment-owned selection (below) changes with a document edit and a reload. Neither path replaces a plugin in a running page.

`composer.intent.prepare` runs synchronously before those validators. Each declaration owns `text`, `dispatchMode`, or both; duplicate field owners reject the selection, and existing `order`/`before`/`after` metadata determines execution. A callback returns a decoded patch containing only its declared fields. It cannot change environment, project, thread, draft, attachment, or authorization identity. Missing required code, exceptions, asynchronous results and invalid patches reject submission. The host validates the transformed text, retains the original draft for conditional restoration, and checks the captured plugin generation again after asynchronous preparation and before dispatch. Pending-question answers and empty-draft Resume retain their existing host paths.

The optional `t3/draft-intent-policy` fixture is emitted as `./policy` by the draft-action producer and can be selected independently with `composer-plugin-smoke-selection.ts --intent-policy`. It changes `[fixture-prepare] text` to `Prepared: text` in the outgoing message. `[fixture-prepare-block]` becomes a marker rejected by the independent draft-action validator, proving preparation precedes validation. The real-artifact composer test also rejects the first dispatch and checks that the original untransformed draft returns before an explicit user retry.

### Commands and shortcuts

A UI release can declare a `command` with a title, `environment`, `project`, `thread`, or `composer` scope, optional search terms, and an optional physical shortcut. Its module supplies the matching `execute` function and optional synchronous `available` predicate. The host command palette, shortcut dispatcher, and `useUiCommand(qualifiedId)` read the same availability and pending state. For example, the independent draft-action fixture declares `t3/draft-action/insert-command`; its toolbar calls the public hook instead of keeping a second action implementation.

```tsx
import { ComposerParts, useUiCommand } from "@t3tools/plugin-api/ui";

export function InsertReference() {
  const command = useUiCommand("example/references/insert");
  return (
    <ComposerParts.ActionButton
      disabled={!command.available || command.running}
      onClick={() => void command.execute()}
    >
      Insert reference
    </ComposerParts.ActionButton>
  );
}
```

Execution receives the captured scope, optional composer snapshot and guarded actions, an `AbortSignal`, and one `idempotencyKey`. Concurrent entry points coalesce into that invocation. Forward its key to any server mutation; the command runtime never retries external work. A route, draft revision, registration, or owner change cancels pending work, and captured composer actions reject after cancellation or completion. Commands are bounded to 30 seconds; handlers must observe cancellation when doing asynchronous work. Server-backed operations still require the server's own authorization and idempotency checks.

Shortcut metadata uses a physical `KeyA`–`KeyZ` or `Digit0`–`Digit9` code plus `shift` and `alt` booleans. The primary modifier is Command on macOS and Control elsewhere; at least Shift or Alt is required. Duplicate plugin shortcuts reject the selection deterministically before activation. Host shortcuts take precedence, and plugin shortcuts yield to dialogs, shortcut capture, terminal/preview focus, composition, and repeat events. The fixture uses primary+Shift+Alt+I. Unsupported scopes make a command unavailable; the host never guesses an active composer when multiple retained controllers match.

After staging, run the real-artifact browser proof separately from ordinary tests:

```sh
cd apps/web
vp test run --config test/composer-ui.vite.config.ts
```

The packaged Linux job additionally checks the real composer with `--composer-plugins` in its available-provider launch. Its evidence includes independently requested JS/CSS, the desktop CSP, button and keyboard rejection, and draft/attachment retention after a view failure. The browser check uses the normal loader and verifies that each artifact can use the host composer context and that corrected text dispatches once through the host send path.

## Following agent work

The optional Follow pane is an independent UI remote. Build the browser contributions and stage them using the composer command above, then select Follow before starting the web development server or rebuilding the application:

```sh
export T3CODE_UI_PLUGINS="$(node scripts/follow-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-follow-plugin-pilot --no-seed
```

Open a thread and choose **Follow** from the side pane's add menu. The pane follows the selected agent's observed work. Interacting with the displayed resource pauses following; **Resume** moves to that agent's current activity. **Pin** keeps a resource selected while other work continues. **Attach context** adds a bounded capture to the current draft and leaves submission to the user.

This viewer consumes the existing client projection through the shared UI module. It does not require a Node artifact, new RPC operation, or separate activity journal. Files show the working copy read by the viewer; recorded tool output and diffs retain their source item and use the existing lazy detail queries. Canonical child-thread relationships supply the agent list, including nested work within a bounded set of subscriptions. Opaque tool calls remain activity records rather than guessed file locations. Observed web links and pull requests open explicitly.

A workspace panel can reveal a particular pending approval or question through `actions.openResource({ kind: "runtime-request", environmentId, threadId, requestId })`. Here `threadId` is the canonical request owner: a provider-native descendant's request can belong to the current root thread even when its execution node implicates a child. Use the owner supplied by canonical evidence; do not infer ownership from an actor label. The host rechecks its live connection, read permission, the root's current project and canonical descendant membership, owner projection, and pending request at the time of navigation. Existing activity authority includes app children in another project while their canonical relationship remains present; losing that relationship revokes navigation. `canOpenResource` is an availability hint, not authority retained across changes. Current-thread requests reveal the existing conversation or composer; an admitted app child opens in the existing side conversation. Selecting a later question does not answer an earlier one, and resolved requests stop being selected. Pending requests whose response capability is `not_resumable` remain viewable with the host's existing unavailable-response controls. Internal authentication and dynamic tool requests have no workspace handoff. This read-only navigation adds no response capability, approval RPC, or plugin-owned approval UI. The workspace surface runs in web and desktop; native mobile does not render it.

Browser and device destinations come from resolved tool results retained by the existing output compaction path. Ordinary session changes do not imply agent activity. For server browsers, including headed desktop tabs, and devices, the host uses its existing authenticated video transport in passive mode. Pausing stops that observer and holds the displayed frame; **Attach context** then adds that immutable frame as an image in the draft. Resume revokes the old capture. Legacy desktop-only browser sessions and PDF previews keep an explicit **Open** handoff. A paused viewer retains its displayed content; closing it never closes the underlying browser or device session. Existing transport permissions still apply; this viewer does not give a read-only session access to legacy Android transport that requires operation permission.

The release uses the same trusted-code and exact React sharing rules as the other UI contributions. Closing the pane or losing its artifact does not cancel agent work. Captures are scoped to the active environment, thread, draft, and contribution lifetime; switching away cannot attach an old capture to a replacement draft. Mobile does not render web UI contributions.

After staging, verify the independently emitted remote:

```sh
cd apps/web
vp test run --config test/follow-ui.vite.config.ts
```

The packaged Linux workflow selects Follow alongside the composer fixtures with `composer-plugin-smoke-selection.ts --follow` and runs `smoke-desktop-app.ts --federated-provider-fixture --follow-plugin`. Its isolated conformance provider emits real file, diff, and command events into orchestration. The packaged client must load Follow's emitted JavaScript and CSS, retain inspected content while newer work arrives, hydrate an omitted diff, resume to the latest command, and attach context without sending or replacing the draft. Screenshots and `follow-workspace.json` are retained in the packaged federation artifact. This proof uses synthetic workspace data and no model account.

### Deployment-owned selection without a rebuild

A deployment that serves the web build but cannot rebuild it can select UI plugins by editing the served `index.html`. Add one link to the document `<head>` whose `href` is a same-origin JSON document holding the same selection that `T3CODE_UI_PLUGINS` would otherwise bake in:

```html
<head>
  <link rel="t3-ui-plugins" href="/t3-ui-plugins.json" />
</head>
```

```json
{
  "format": 1,
  "plugins": [
    {
      "enabled": true,
      "release": {
        "format": 1,
        "pluginId": "example/draft",
        "releaseId": "v1",
        "hostApiVersion": "1",
        "reactVersion": "<host React version>",
        "contributions": [{ "localId": "action", "kind": "toolbar", "order": 0 }],
        "artifacts": { "web": { "entry": "/federation/draft/mf-manifest.json", "expose": "./ui" } }
      }
    }
  ]
}
```

The link is the whole contract. Without it the application makes no descriptor request and never loads the descriptor code, so an unmodified deployment behaves exactly as before. The descriptor takes the place of the `T3CODE_UI_PLUGINS` input wherever that input is empty: on its own, or merged with a baked `T3CODE_FEATURE_PLUGINS` selection exactly as a baked UI selection would be, so a descriptor `selectedReplacement` may name a replacement that a feature plugin contributes. A baked `T3CODE_UI_PLUGINS` selection stays authoritative and the link is ignored, which keeps existing build-time behavior unchanged. The descriptor is validated by that same selection merge before any remote artifact is requested, and a descriptor that is missing, unreadable, redirected, or invalid stops startup with a boot error rather than silently starting without the plugins the deployment asked for. Changing the descriptor takes effect on the next page load.

Each release's `artifacts.web.entry` may point at a build hosted on another origin over HTTPS. The manifest and chunks still load through the normal Module Federation runtime, with the same identity, React version, and UI API version checks as a same-origin build. Plain HTTP is accepted only on loopback. The descriptor itself must be same-origin because it chooses executable code: it is requested with redirects refused, and its protocol and host must match the page over `http`, `https`, or the desktop's own `t3code`/`t3code-dev` scheme. A page loaded from any other protocol, such as `file:`, ignores the link with a boot error rather than trusting an origin the browser reports as opaque. The remote builds the descriptor names are trusted for the same reason the baked selection is.

This path adds no archive downloader and relaxes no Content Security Policy. A remote build is a static tree of manifest and chunks that the host requests directly, which is also what the packaged checks stage and serve; a ZIP or other archive is not an accepted input, so a build distributed that way must be unpacked onto a static host first. The deployment serves the descriptor and either hosts the build's subtree itself or points at an HTTPS host that serves it with CORS headers. The packaged desktop application is a separate case: its document policy allows scripts only from `'self'` and a fixed set of hosts, so a desktop package that should load a cross-origin build needs that origin added to its own policy by the packager. The packaged Linux evidence below covers only same-origin subtrees served through `t3code://app`.

The host runtime hooks are unchanged. A selected plugin's `activate` callback runs once its module is registered, and a contribution that fails to load, misses its deadline, or fails a check is reported as unavailable without preventing the rest of the application from starting. The descriptor only decides which releases are selected; it does not add lifecycle, isolation, or a way to load a plugin the host has not been built to accept.

## Pull request review queue

Build and stage the Review queue UI fixture before starting the web app.

```sh
vp run --filter @t3tools/plugin-review-queue build:federation
node scripts/stage-composer-federation.ts --review-queue
export T3CODE_UI_PLUGINS="$(node scripts/review-queue-selection.ts)"
vp run dev --home-dir /tmp/t3-review-queue-pilot
```

Open a pull request's Code tab and choose **Review queue** from **Review layout**. The first group lists loaded files with unresolved conversations so you can address feedback first. The next group orders unviewed files by total additions and deletions so the largest changes are easy to find. Choose a file to jump to it in the live diff. Choose **Default** to return to the built-in layout.

To author a layout, declare `pull-request.code-view` with a menu label and render `children` to keep the live diff in the layout. Use `onRevealFile` with a path and optionally `{ side, line }` to jump to a line. `commitOid` identifies the selected commit when the reviewer narrows the diff. `headOid` identifies the PR head, and `headChecks` is `null` while the report is stale. Web and Electron share the renderer. [Example](../../packages/plugin-review-queue/src/client.tsx) · [Public types](../../packages/plugin-api/src/ui.ts)

## PR Lens

PR Lens lives in this workspace beside the other UI plugins. Build its remote and stage it for a same-origin deployment:

```sh
vp run --filter @t3tools/plugin-pr-lens build:federation
node scripts/stage-composer-federation.ts --pr-lens
```

Select the release in [the example selection](../../packages/plugin-pr-lens/examples/selection.json) through the deployment descriptor above. For HTTPS hosting, serve the entire emitted directory and set the manifest URL in that selection. In the Code tab, choose **Review layout → PR Lens**. Choose **Default** to return to the built-in layout.

**Explore** starts with the changed files. When the review is linked to a thread with TraceDecay's `code-query` read operation, it also provides symbol search, callers, callees, change impact, and candidate tests. The selected server release is discovered from the host's operation catalog. Queries describe the linked workspace index; they do not reconstruct a historical PR revision. The view reports partial coverage, unresolved references, and revision mismatches. Source inspection reads the reviewed revision. Changed-symbol focus and exact symbol line jumps require its bytes to match the index's verified source digest; without that proof, the view retains file symbols. File dependencies remain a list when the provider does not supply connecting edges. Reviews without a linked index retain the diff and **Narrative**.

**Narrative** automatically reads a changed `.github/pr-lens.graph.json` from the selected revision and reuses matching maps for that revision during the session. Use **Graph options → Open graph…** for a local GraphDoc. **Generate map with agent…** prepares a request using the PR's merge base and head; review and send it, then open the validated JSON returned by the agent. **Expand canvas** enlarges the workspace. Select a walkthrough step or anchored diagram shape to inspect its source; **Back to map** or Escape preserves the selected step. The Source locations list follows the displayed scope. Head-side lines require a matching head SHA, and base-side lines require an exact base SHA supplied by the host. Otherwise navigation opens the file while retaining its base or head identity, including renamed files.

## Scoped feature queries

The paired thread-context fixture adds a server operation and a composer action without claiming a provider ID. Build both target containers and stage the browser subtree:

```sh
vp run --concurrency-limit 1 --filter @t3tools/plugin-thread-context --filter @t3tools/plugin-index-progress build:federation
node scripts/stage-feature-federation.ts
```

Keep its Node artifact server running in another terminal:

```sh
vp run --filter @t3tools/plugin-thread-context serve:federation
```

Then select the paired release before starting an isolated development server:

```sh
export T3CODE_FEATURE_PLUGINS="$(node scripts/feature-plugin-smoke-selection.ts)"
vp run dev --home-dir /tmp/t3-feature-plugin-pilot
```

Use a fresh home directory, create a project and a persisted thread, then choose **Insert thread context** in its editable composer. The browser artifact calls the Node artifact through the existing authenticated connection. The server reads canonical project and thread titles and the fixture's persisted labels, and the action appends them to the draft. No provider credentials or model call are needed. This selection can run alongside the provider and UI selections above; feature contributions use the same composer registry.

The operation requires `orchestration:read`. The environment is the authorization boundary; the host additionally rejects a different environment, a missing or deleted project/thread, and a thread that belongs to another project. Requests carry a release, operation version, and activation generation from that environment's handshake. An older host without this advertisement, a missing artifact, or a different release disables the action. A request interrupted by navigation, editing, disconnect, or cancellation cannot apply its result to a replacement draft or connection.

For the unavailable case, point the selected Node entry at `http://127.0.0.1:3103/missing.json` and restart only the server. For an available but incompatible server, leave the browser selection on `thread-context-state-v2` and select Node release `thread-context-v2` with expose `./feature-v2`. Both target artifacts are trusted executable code. Start resources inside activation or invocation scopes so the host can finalize them on failure, deadline, or shutdown. Upgrades require restart.

The focused Node proof co-loads real provider and feature containers, checks actual shared Effect and state-service identities, and verifies activation cleanup. It closes and reopens SQLite and activation scopes against the same temporary database for initialization, upgrade, and compatible code rollback. The emitted migration also exercises failed adoption, safe retry, and unknown-field retention:

```sh
node apps/server/scripts/check-feature-federation.ts
cd apps/web
vp test run --config test/feature-ui.vite.config.ts test/feature-ui.browser.test.tsx
vp test run --config test/feature-ui.vite.config.ts test/feature-layout.browser.test.tsx
```

### Owned state and recovery

Stateful feature manifests use format 2; stateless releases retain format 1. A host predating format 2 rejects that configured selection before loading code. Host rollback must satisfy the core database's migration-history checks as well as plugin-release compatibility; removing the selection does not undo a core database migration. Browser UI metadata retains its existing format and API version.

The host reserves the declared namespace for a stable plugin ID and owns the SQLite transaction. Plugin migration receipts are separate from core migration history. Failed or interrupted preparation rolls back the data and receipts together. Once preparation commits, activation failure preserves the committed schema; restoring an earlier release is permitted only within the recorded reader compatibility floor. A floor change requires a new schema migration. Checksums identify declared migration history; they do not sign or authenticate an artifact.

This increment stores one bounded JSON document per plugin namespace in its owning environment. The fixture initializes labels in v1 and adds a field in v2. An older compatible reader can decode its known fields while the host retains the complete stored document. Disabling the feature, omitting its selection, or losing its artifact leaves data and ownership intact. The adoption API accepts an explicitly supplied, versioned legacy snapshot; a selected distribution must supply its own audited legacy-data mapping.

Explicit cleanup is host maintenance for a stopped or absent plugin. It removes owned payload and migration rows without loading plugin code, while retaining the namespace reservation and adoption provenance. This prevents ownership takeover or silently reimporting a deleted legacy source. Running activations hold immutable startup snapshots; live cleanup and reconciliation are outside this increment. The browser operation remains read-only.

The packaged job adds `--feature-plugins` to the matching launch, `--feature-server-unavailable` to the missing-artifact launch, and `--feature-release-mismatch` to the mismatch launch. It verifies real browser chunks and the real authenticated server query in the matching case, and a disabled action with a retained draft in the other cases. Its evidence includes feature screenshots and operation/activation server spans alongside the existing provider and composer checks.

### Transactional commands and durable tasks

The independent transaction fixture declares durable commands and project collections in separate Node and browser containers. It adds a composer action through the same authenticated environment connection. A command requires `orchestration:operate`; current environment, project and thread ownership are checked before even returning a saved receipt. If a response is lost, retry the same command ID and input to recover that receipt. Generating a new ID requests a new mutation. Reconnection never automatically resends a command.

The host commits the feature snapshot, versioned extension events, attributed notices, same-project relations, owned-work cancellation, queued tasks and command receipt in the existing event sink's transaction. Deciders receive immutable snapshots, a fixed logical time and stable allocated IDs; a revision race can rerun a decision without changing those inputs. Mutable domain state remains separate from the immutable environment configuration prepared during activation. An unsupported state version is retained and rejected rather than rewritten by an older handler.

Project collections are owned by a plugin and canonical project, shared across its threads, and retained with the host database when code is disabled or the project is deleted. Deletion makes them inaccessible; it does not silently erase user data. Read operations, context contributors and declared Node services can read them through the public project-storage service. Pure command plans can include project writes; the host commits all collections, domain state, events and the command receipt in the same transaction. A conflict in any collection rolls everything back. Background tasks and project workers can also write through their original current lifetime fence. These direct writes are separate side effects from a task's eventual domain outcome: retries reuse the mutation ID and identical changes to recover their receipts. Revision checks prevent lost updates and mixed pagination; recorded migration history rejects changed conversions and older writers. Explicit delete or clear mutations remove owned records while preserving replay receipts, so retrying an old deletion cannot remove newer data.

Task handlers are pinned to one admitted activation. Missing or incompatible handlers leave work parked without spending attempts or blocking ordinary turns. Task completion and its outbox settlement share a transaction and require the current worker, attempt and activation. Host Stop and thread deletion cancel owned work without loading the plugin. Extension observations are retained in a separate journal; this is not a promise that the bounded core event log can reconstruct every historical projection. Live replacement, broader generation policies and extension streaming remain later work.

After building and staging the package's federation outputs, run the real artifact and browser proofs:

```sh
node apps/server/scripts/check-feature-domain-runtime.ts
cd apps/web
vp test run --config test/feature-ui.vite.config.ts test/feature-transaction.browser.test.tsx
```

For the packaged check, generate the browser selection with `node scripts/feature-plugin-smoke-selection.ts --transaction` before the application build, then add `--feature-transaction-smoke` to the matching launch. The Node proof reopens activation scopes and one temporary SQLite database, including a claimed task before simulated process loss. The packaged check exercises the emitted UI, the authenticated server command, persisted receipt and completed task, and captures the retained draft and before/after layout.

### Project workers and derived indexes

An admitted feature can declare a project worker for work that must start without an active thread, such as a workspace watcher or a local index. The host starts it for existing and newly created projects after dependencies are ready. Each attempt gets canonical project metadata, a bounded worktree query, declared services, project collections and its own activation generation. Unload, project deletion, workspace replacement and server shutdown close its scope; archived projects stop unless the declaration includes them. A failed or unexpectedly completed worker releases its processes before the host applies the declared bounded restart policy. Terminal failure is reported through host status and logging; it does not create an artificial thread or agent command.

Worker mutations use a stable plugin/worker identity plus the caller's logical mutation ID. The generation is a freshness fence and does not change receipt identity on restart. A worker should store its durable cursor in its collection and use revision checks when applying updates. An old attempt cannot keep reading or writing after its project lifetime ends. This is replay-safe storage, not a promise that external filesystem or process effects occur exactly once.

Workers that explicitly declare canonical evidence can ingest threads without a client opening them. The host remains authoritative for transcripts, thread relationships and linked pull requests; derived indexes retain source references and hydrate through current host reads. Moving or deleting a thread invalidates its old project's sources, including previously selected handles. The chunked canonical thread record preserves the existing host contract instead of introducing a parallel correlation or PR-link model.

Evidence version 2 also reads visible linked pull requests through the host's existing provider credentials and read caches. Link, workspace and lifetime changes invalidate an in-flight observation; unrelated message activity does not. Detail, activity and checks retain the freshness, availability and truncation metadata their host contracts expose. They do not promise an exact base commit or checks pinned to the detail's head commit, so code attribution still needs explicit Git evidence.

Manifest 29 and evidence version 3 add chunked canonical execution nodes, subagents, runtime requests and provider threads. Their native statuses stay separate: a completed root run can still have active children or pending background work. Active queries use indexed stored-status filters; they are not a claim that a task succeeded or that every retained node still belongs to a live run. A runtime request remains owned by the admitted thread; its node ancestry identifies implicated work only as precisely as the host recorded it. Provider records belong to their explicit app thread, or to the actual owner node's thread when no app thread exists.

A node and its subagent record can share an identity and describe the same actor. Count actors through those relationships; background tasks also include commands and monitors, so their count is not an agent count.

Project-worker evidence version 2 grants these execution reads. Its change feed includes coalesced affected-owner invalidations for node, subagent, runtime-request and provider ownership changes, including updates recorded on another thread's stream. These are refresh hints over canonical projections, not another execution log. A cursor from before complete coverage requires rebuilding; a change that moves beyond a page's fixed watermark is read in the next window. Older worker and thread evidence declarations retain their existing capabilities.

Capture the project cursor before enumerating current worktrees. On initial admission, pruning or uncertain historical ownership, rebuild derived sources before persisting the replacement cursor. Catch-up fixes a watermark across pages and can return an empty incomplete page while advancing over another project's events. After draining it, the interruptible wake hint avoids idle polling; hints are coalesced and may concern another project, so durable catch-up remains authoritative. This first implementation scans bounded windows of the shared event log per worker. It avoids copying transcripts, but large multi-project installations should measure irrelevant-event scanning before choosing ingestion concurrency.

The host also supplies a stable derived-cache directory. It survives ordinary restart and plugin disable so a native index can reopen its own database. A changed workspace root, recreated project or declared worker version selects a new cache revision and removes older revision directories. Project deletion removes the derived cache, while project collections keep their existing data-retention policy. Plugin uninstall without project deletion retains derived files; operators can remove that plugin's cache while it is stopped. Cache files are disposable and must not be the only copy of user-owned data. Persist the cache revision with an index cursor so an old index cannot silently become current after a workspace change.

Bundled data, Node workers and native executables are declared with hashes, exact sizes and supported platform/architecture variants. The host verifies and stages their bytes before activation. Native entries require executable mode and run by their verified absolute path on Linux and macOS; Windows native executable admission is not supported yet. Node entries use the host's Node runtime on all three platforms. Workers receive one JSON initialization line containing project, generation, cache and plugin input, then emit bounded JSON lines through a backpressured stream. The host owns process termination and bounded stderr collection. These are trusted extensions, not an operating-system sandbox. A native CodeGraph integration must package a compatible executable and any required data or libraries; arbitrary shell commands, ambient PATH lookup and a generic process API are not part of this interface.

After building the thread-context fixtures, run:

```sh
node apps/server/scripts/check-feature-project-worker-runtime.ts
```

With the feature UI artifacts staged (`node scripts/stage-feature-federation.ts`) and Playwright Chromium installed, run `node scripts/check-project-index-search.ts` to open two indexed entries through the paired web palette. The check verifies both destination keys and confirms the project still has zero threads.

The emitted fixture starts for a project with no threads, watches a workspace file, commits the resulting index through project storage, and exposes it through an authorized project-scoped read before a user thread is created. The checker closes and reopens SQLite and the runtime, verifies the same cursor and cache without a duplicate mutation, then creates and deletes another project. Captured child PIDs establish cleanup on deletion, unload and server stop. Focused host tests additionally exercise root invalidation, stale storage handles, bounded retries, malformed frames and verified native execution.

### Checkpoint scoring, controlled generation, and MCP reads

The format-4 scoring fixture adds a read operation exposed through both the authenticated UI connection and the existing checked MCP registration. Both enter the same admitted operation with a canonical environment/project/thread scope. Format-24 releases can also bind a tool to a declared durable domain command. Those tools require an explicit retry ID and keep the command's revision checks and receipt semantics. Data-only tools can change feature data but cannot emit host intents or enqueue tasks; commands with host effects require the same broadest-access grant as owner workflows. Both use the checked MCP authorization path, and command receipt identities remain private to the authenticated caller.

The transaction fixture exposes `read-notes` and `remember` over that production MCP bridge. Reads return the shared project collection revision; `remember` requires that revision and atomically commits the note, caller attribution, domain state and command receipt. Its independently emitted Node proof reads the note from a sibling thread, refuses a stale collection revision without changing the domain, and replays the original command after reopening the host database. The fixture's task-owned `project-records` collection remains separate from these command-owned project notes.

Finalization declarations are persisted host metadata. The host distinguishes terminal completion from checkpoint readiness and captures bounded final assistant evidence when it schedules the corresponding task. The core projection update, trigger receipt and outbox insertion share one transaction. Scheduling never executes plugin code. Matching metadata from a previously validated release can queue parked work while its enabled artifact is unavailable; disabling or omitting the selection suppresses new triggers. Existing queued work and committed data remain retained. Task execution still requires a live, compatible admitted handler, and duplicate receipts survive outbox compaction.

Generation runs outside the transaction through an explicit configured HTTP text-generator account and model. This slice supports isolated input with no tools and no workspace access. Agent CLI runners, model options and other policies fail closed. Cancellation, deadlines and registration/claim fences prevent late results from committing. The scoring fixture's clear command cancels its owned work and retains the usual command receipt semantics. It does not yet define general workflow freshness or supersession policy.

Build and stage the feature containers as above, then run:

```sh
node apps/server/scripts/check-feature-scoring-runtime.ts
cd apps/web
vp test run --config test/feature-ui.vite.config.ts test/feature-scoring.browser.test.tsx
```

The emitted Node proof uses real checkpoint capture, SQLite, task execution and a local HTTP model fixture. It checks immutable evidence, duplicate scheduling, missing-code recovery, UI/MCP result equality, clear during generation and activation closure. It closes and reopens database and activation scopes; it does not simulate an operating-system process crash. No paid model or provider credentials are required.

For the packaged proof, build with `node scripts/feature-plugin-smoke-selection.ts --transaction --scoring` and add `--feature-scoring-smoke` to the matching desktop launch. The smoke runner prepares one pending checkpoint task through the real event sink in its isolated historical database copy before launching the app. The production worker calls the local model on port `3106`, and the emitted toolbar reads the persisted score without changing the draft or attachment. The runner owns the scoring Node artifact server on `3105`; its screenshots, request evidence, durable records and production spans join the uploaded desktop artifact. Deterministic tool execution checks do not measure whether a real model chooses the tool appropriately. The MCP eval uses an opt-in dynamic-feature catalog adapter with the production toolkit and fixture schemas. It covers saved and pending results, unavailable code, durable note commands, refused mutations, unrelated work, and an absent selection. Run the deterministic adapter tests and both provider dry runs described in `evals/mcp-tool-use/README.md` before the separate live model-choice evaluation; dry runs are not model-choice evidence.

### Resumable progress and packaged helper resources

The format-5 index fixture starts bounded durable tasks through the existing command boundary. Each task runs one declared Node helper and commits a progress event together with the updated domain snapshot. The authenticated subscription delivers those committed records, so reconnecting a browser does not restart work. The feed registers its wakeup before its first database read; snapshots, events and the replay position come from one SQLite transaction. An expired cursor or an oversized replay explicitly requests a fresh snapshot. Clients acknowledge a cursor only after their update callback completes, and old connection attempts cannot apply to a replacement session.

Build and stage both feature packages with the command above. The emitted Node proof commits the first helper result, closes the producing runtime, and starts a separate Node process against the same SQLite database and staged resources. That process loads the emitted remote with a fresh federation cache and activation generation, resumes the saved cursor, completes the remaining tasks, and checks cancellation and helper failure/recovery. This proves recovery after a clean runtime shutdown; abrupt process loss and lease-expiry recovery need a separate proof:

```sh
node apps/server/scripts/check-feature-index-runtime.ts
cd apps/web
vp test run --config test/feature-ui.vite.config.ts test/feature-index.browser.test.tsx
```

For an isolated development launch, start the index artifact server with `vp run --filter @t3tools/plugin-index-progress serve:federation`, set `T3CODE_PLUGIN_RESOURCE_ROOT` to the absolute `packages/plugin-index-progress/dist/resources` directory, and add `--index` when generating the feature selection. The server artifact uses port `3107`. The fixture toolbar starts or stops its own index work; removing an observer leaves committed work running. Declared helper failures commit a failed state that can be retried. Kernel Stop interrupts owned work while retaining its last committed progress; the feature Stop action also records the cancelled domain phase. General projection of host task lifecycle into plugin state remains a later capability.

For the packaged proof, generate the selection with `node scripts/feature-plugin-smoke-selection.ts --transaction --scoring --index`, set the resource root before building, and add `--feature-index-smoke` to the matching desktop launch. The build copies only selected, target-compatible resources after checking their digests. Electron supplies the installed resource directory outside ASAR, overriding the development resource root. The smoke check verifies the installed bytes and the emitted UI's completed progress, retained draft and attachment, SQLite receipts, completed tasks and helper execution spans.

This resource capability accepts a declared, bounded JSON request to a verified, self-contained Node script. It uses the host process runner, a private working directory, an explicit minimal environment, bounded output and deadlines. Cancellation and activation/task claim fences apply before and after execution. It is a lifecycle and packaging boundary for trusted plugins; it does not sandbox plugin code or introduce a general native binary installer. The fixture counts symbols in three bundled source samples; real workspace discovery and indexing policy remain feature work.

### Coordinated provider context and delivery receipts

Format-6 releases may declare Node-only context contributors through `@t3tools/plugin-api/feature-context`. They do not need dummy browser contributions or operations. Releases with UI contributions still require a web artifact; earlier formats retain their existing requirements. The notes and required-policy fixtures are separate emitted containers built by the thread-context package:

```sh
vp run --concurrency-limit 1 --filter @t3tools/plugin-thread-context build:federation
node apps/server/scripts/check-feature-context-runtime.ts
```

The checker starts its own artifact servers, selects both containers, writes their owned source domains, and invokes the production runtime, coordinator, and SQLite delivery store. It covers ordering, the shared allowance, stale and deleted sources, required missing code, steering, accepted/uncertain replay, environment separation, and public receipt reads. Its recovery phase uses five fresh Node processes and three parent-owned `SIGKILL` boundaries: a known pre-dispatch refusal remains retryable, consumption without acknowledgement remains uncertain, and accepted settlement survives death before observation catch-up. A missing-code host preserves the records; a restored contributor resumes its owner-scoped cursor without repeating the controlled provider effect. This proves process-crash recovery with SQLite/WAL and emitted contributors; an actual native provider conversation and the full editor/draft contract require their separate checks.

Contributors declare a stable local ID, version, ordering value, required/optional policy, phase set, and per-contributor allowance. They collect typed items and revalidate their selected source revisions. The invocation exposes their own domain snapshots, declared project collections and services, and filtered delivery receipts in the host-selected environment/project/thread. Receipts contain source references and the plan digest, not another plugin's content or the user prompt. A contributor may use these receipts to distinguish already occupied native history from a new attempt.

The host reserves required contributions before optional ones, then renders selected items in deterministic order. The shared UTF-8 allowance includes headers and separators and accounts for built-in handoffs, native history occupancy, restart context, user input, and attachments. `maxTokens` currently uses a four-byte allowance per declared token; it is not a provider-tokenizer guarantee. Each callback has a bounded preparation lifetime and closes its invocation resources before dispatch. Missing or invalid required contributors block the affected send. Optional failures omit that contributor with a host diagnostic.

Before provider dispatch the host persists the immutable selected plan and digest, revalidates contributors, and checks the current run/attempt, message, provider target, owned-source revisions, and active relations in one host database snapshot. A changed optional source can produce a bounded replan; a changed required source refuses dispatch. No plugin callback or external I/O runs inside that database check. Provider acceptance settles the receipt as accepted, explicit refusal leaves it unsent, and an ambiguous failure or interruption after dispatch is uncertain. Accepted or uncertain attempts cannot be resent merely by changing the native target, disabling the contributor, or removing it from selection. A dropped terminal may supersede acceptance without being overwritten by a late return.

Normal turn starts and steering use the coordinator. When context contributors are selected, ordinary turn starts use the existing inline handoff path so required context is checked before any native-history injection. Explicit slash and compaction paths retain their existing behavior. Selection changes require restart. The delivery journal is host-owned recovery evidence; this slice does not expose arbitrary provider-history mutation or promise exactly-once delivery to an external provider.

### Persisted thread kinds and policy bindings

Format-7 Node features may declare `threadKinds` through `@t3tools/plugin-api/feature-thread-policy`. A kind has a plugin owner, local ID, contract version, configuration version and a public configuration codec. Format 7 requires its routing and continuation declarations to explicitly select the version-1 built-in chat policies. Format 8 adds custom routing; format 9 adds durable continuation; format 10 adds exact controls for queued work in an owned child; format 11 adds interruption of a captured active owned execution; format 12 adds explicit ownership of the original child execution; format 13 adds host-owned approval proposals for ordinary message routing; format 14 extends approval to durable continuation decisions. Unsupported policy declarations are refused.

Build the independent thread-policy fixture and run its real federation/SQLite proof:

```sh
vp run --concurrency-limit 1 --filter @t3tools/plugin-thread-context build:federation
node apps/server/scripts/check-thread-policy-runtime.ts
node apps/server/scripts/check-thread-policy-defaults-runtime.ts
```

The emitted fixture is `dist/federation/thread-policy-node/mf-manifest.json` with expose `./thread-policy`. It contributes `t3/thread-policy-fixture` / `review` / contract `1`, with configuration version `1` and an encoded configuration such as `{ "label": "Review" }`. Select its format-7 release on the owning server through the existing feature selection mechanism. Selection changes require a server restart.

The authenticated `thread.create` command and `orchestration.launchThread` accept an optional `policySelection`. An explicit selection wins. An ordinary creation without one resolves `defaultThreadPolicySelection` from the owning server's current settings and persists the selected binding at revision 1. A project override takes precedence over the environment value; an absent project key inherits, while a project value of `null` explicitly selects built-in chat. An environment value of `null` also selects `t3.chat` / `chat` / contract `1`, configuration version 1 and `{}`.

Configure the environment default through the existing authenticated settings update path, using a selection such as:

```json
{
  "defaultThreadPolicySelection": {
    "kind": {
      "pluginId": "t3/thread-policy-fixture",
      "localId": "review",
      "contractVersion": "1"
    },
    "configVersion": 1,
    "config": { "label": "Review" }
  }
}
```

For a project, put the same field inside its `projectSettingsOverrides` entry. Remove that key from the project's replacement override entry to inherit the environment again; use `null` to choose built-in chat instead. Each selector replaces its kind, configuration version and configuration together. Changing a default through authenticated settings updates requires both `settings:write` and `orchestration:operate`, including removal or reset of an existing project default.

Defaults apply once when an ordinary thread is created, including ordinary scratch and remote-linked creation. Existing threads keep their saved bindings when settings change or another feature is installed. Native imports, adopted delegated children and workflow-owned creation retain their own explicit or built-in selection rules. A fork retains its source's kind and configuration and starts its own binding history at revision 1.

A feature-selection manifest with `format: 2` can declare `defaultThreadPolicySelection` using the same kind and configuration shape. The selected release must enable that compatible thread kind. An environment or project must explicitly set its own `defaultThreadPolicySelection` to `"distribution"` to inherit it. Older settings with no field and existing `null` values still select built-in chat; installing a distribution cannot silently reroute ordinary creations. Project settings retain precedence, and an explicit creation selection still wins. Changing inheritance requires the same settings and orchestration permissions as choosing a particular kind.

Distribution inheritance resolves through the retained runtime before a new thread is admitted. A missing default, missing artifact or invalid configuration refuses new inherited work; it does not fall back to built-in chat. The resolved binding is saved at revision 1, so a later distribution change affects only new threads. Accepted creation retries and host Stop remain available when the selected code is missing. Changing the selected distribution uses the existing server and browser restart procedure.

Saving a selector does not require its plugin to be available, but creating a thread from it requires the current kind and configuration to validate. An unavailable or incompatible kind, invalid configuration, or malformed saved settings refuses creation that consults defaults. A custom default is never silently replaced with chat. Choose built-in chat explicitly or reset the relevant default to `null` to create ordinary chat without changing any existing custom-kind thread.

Use `thread.policy.rebind` with `selection` and `expectedBindingRevision` to change an idle thread. The caller supplies a command ID and retains it for ordinary command replay. The scoped capability below additionally records the complete request and original outcome for exact receipt recovery. Rebinding requires `orchestration:operate`, validates the target codec and increments the revision. It refuses active or queued runs, pending approvals, unfinished delegated work and outstanding owned tasks. The database transaction rechecks both the binding and unfinished work, so concurrent plugin work cannot race past a preflight check. A launch that reuses a thread cannot implicitly rebind it. Configuration migration is explicit: the request must already be valid for the target configuration version; admission never rewrites saved configuration through codec defaults or transforms.

`orchestration.getThreadPolicy` requires `orchestration:read`. It returns the current binding, explicit availability and a bounded history page. The current binding and history share a database snapshot. `beforeRevision` pages backwards; pages are limited to 100 entries and 256 KiB of encoded history. Shell synchronization carries only the kind, configuration version and binding revision; full configurations are read per thread. Binding history is independent of retained orchestration events and is erased when the thread is deleted. Shared client runtime commands expose `rebindPolicy` and `readPolicy`, with environment-specific permission checks.

Send and queue admission resolve the selected kind, then fence its binding and activation at commit. Provider start, steering and native resume paths recheck before dispatch. Unavailable code leaves read/history and Stop usable; it does not turn a custom-kind thread into ordinary chat. Automatic queue promotion keeps the queue intact. Policy-blocked provider effects are deferred for 30 seconds without consuming an execution attempt and remain cancellable by Stop. Existing process-loss recovery still retires process-bound provider effects; this does not add automatic replay of uncertain native I/O across a server restart. A refusal after a run has entered execution can still use the existing run-failure path; durable suspension and recovery of active runs remains a later capability.

The binding checker loads an independently emitted Module Federation artifact with the host's actual SDK and Effect identities, commits creation and rebinding through EventSink, checks receipts and stale activation fences, closes the runtime, and reopens SQLite with the remote unavailable and then restored. The defaults checker uses the same emitted kind with the real persisted settings service and Orchestrator creation. It checks the no-plugin baseline, environment/project/explicit precedence, reset and inheritance, unchanged existing bindings, malformed saved settings, missing-code refusal and restored configuration validation across fresh settings scopes and reopened SQLite. It also opts into a distribution default, changes the distribution across restart, and checks preserved bindings and exact creation replay with the distribution missing. Neither checker calls a provider or model. Orchestrator and provider-boundary regressions cover the remaining admission paths.

Federated composer contributions use `useFeatureClient().threadPolicy` to read the mounted thread's policy/history, rebind it, and recover a previous request. The host pins the environment, project and persisted thread before waiting for its connection; the server independently verifies membership and authorization. Policy reads require `orchestration:read`; rebinding and receipt recovery require `orchestration:operate`. Reads and recovery remain usable when the selected kind's Node code is missing. Creating a thread or choosing project defaults is outside this persisted-thread capability.

Keep the entire rebind request—scope, command ID, expected binding revision and selection—until its outcome is known. After an uncertain response, call `recover` with that exact request. Recovery does not execute a mutation. A committed outcome identifies the binding saved by that command, which can differ from the thread's current binding; read again to refresh the view. A missing receipt is a point-in-time observation, so an explicit retry must reuse the original request and must retain any earlier uncertainty until a committed or rejected receipt resolves it. The server rejects changed payloads or another command type under the same ID. Policy receipt metadata commits with the binding/history and survives event compaction. Soft-deleting the thread prevents scoped recovery; physically purging its row or deleting the core command receipt removes the recovery record.

Pass both manifest URLs to `threadPolicyRelease(nodeEntry, webEntry)` to enable the independent policy-controls UI alongside the Node fixture. The browser manifest is staged at `/federation/thread-policy-fixture/mf-manifest.json`; omitting the web URL preserves the Node-only fixture. Build the producers as above, then run the browser proof:

```sh
node scripts/stage-feature-federation.ts
cd apps/web
vp test run --config test/feature-ui.vite.config.ts test/feature-thread-policy.browser.test.tsx
```

The browser case loads the emitted remote in the actual host composer and uses controlled RPC responses to exercise missing-code reads, a lost committed reply, explicit recovery/retry, navigation and retained draft text. The separate emitted Node/SQLite and server tests establish persistence, authorization and transaction behavior. This does not claim a packaged policy interaction or an authenticated provider conversation. The small policy controls exercise persisted-thread binding operations as a conformance fixture rather than a production workflow port.

### Federated routing and owned child work

Format 8 adds a synchronous `after-message-plan` routing hook. A kind's `routing` declaration identifies its local handler, contract version and same-plugin domain. The handler receives copied, frozen JSON: the selected binding, the admitted message, the host-planned parent run/node, its domain snapshot, captured revisions, logical time and allocated identities. It returns either an `augment` decision with a `FeatureDomainPlan` or a fixed refusal. This hook composes with the ordinary host message plan. Format-8 `continuation` delegates to built-in chat; a custom continuation requires format 9. Replacing the parent execution lifecycle remains a separate capability.

Declare the domain alongside the kind in the same release. A format-8 domain referenced by a routing hook may expose no public commands, so internal policy state does not require a dummy mutation API. The existing domain plan supports state, events, notices, descriptive relations and maintenance jobs. This hook additionally admits `related-work.create`, which requests an ordinary app-owned delegated task under the active parent run. The host chooses stable child identities, validates the provider and mode ceilings, and records the policy owner and work key on the existing subagent projection. Policy-created children explicitly use built-in chat at revision 1; they do not inherit the parent's routing hook.

The host captures the parent revision before planning and checks domain/target revisions, full policy binding and active generations before commit. Core events, child work, domain changes, domain receipt, command receipt and outbox entries share one SQLite transaction. Plugin callbacks and codecs run before that transaction. A rejected plan leaves no new parent message, child or domain write; an accepted receipt replays without invoking the handler. A `stale-decision` refusal means the planning data changed and the same uncommitted command can be retried. Synchronous execution and bounded JSON are authoring constraints, not a sandbox for untrusted JavaScript.

Related-work keys are unique within the owning binding and parent run. Descriptive relations do not grant cancellation authority. The existing host Stop lifecycle discovers app-owned children even when the selected routing plugin is unavailable. Already committed child work remains ordinary host work; restoring a plugin does not repeat the policy decision or replay uncertain provider I/O.

Format 10 supplies routing and continuation callbacks with a bounded `relatedWork` snapshot of their own still-open local child tasks and previously owned executions. Targets identify the original parent run, task, child thread and creation key. `related-work.enqueue` adds a text-only execution under a new stable key through the child's ordinary queue planner. This first increment requires an active child: an idle child that would start immediately or a child with a held queue returns `busy`. The host inherits the child's current model and modes and repeats its mode ceilings. A continuation may enqueue or cancel existing owned work but cannot create a new child.

`related-work.cancel` names both the execution key and exact queued run. Started or settled executions return `busy`; user-created work and later user-owned task episodes are outside the snapshot and cannot be cancelled through this capability. Each policy-enqueued run retains immutable source and ownership metadata. Ordinary user follow-ups do not inherit that authority. Formats 8 and 9 retain their original callback input shape and cannot request these controls; a snapshot that exceeds the host budget is refused without silently omitting work.

Capture reads parent and child revisions before their state. Admission rechecks those revisions together with the original task, binding and ownership in the domain transaction. Parent and child Stop cutoffs also fence queue promotion and provider startup, using the execution's original queue ordinal even if ordinary promotion renumbers it. Missing or incompatible parent policy code parks work that has not started. Exact queued cancellation does not invoke whole-child Stop or interrupt another provider turn.

Format 11 exposes a confirmed active attempt and provider-turn handle on each owned execution. `related-work.interrupt` must copy that exact handle, execution key and run identity. Preparing work without a live turn remains busy; queued work uses cancellation. Format-11 controls cover executions originally enqueued by the policy. Format-10 callbacks retain their original input shape without active handles.

Format 12 lets `related-work.create` opt into ownership of its first execution with `initialExecutionKey`, using the same identifier rules as a follow-up key. The host records that key and `origin: "create"` atomically with the initial run, task, domain decision and receipt. Once running, the original execution appears in `relatedWork` with its exact interrupt handle. Creation still starts the child immediately; this option does not introduce an initial queue mode. The key shares the task's execution namespace with follow-ups and cannot be reused, including after a release downgrade hides the original execution from its callback.

Omitting `initialExecutionKey` retains task ownership alone. Existing unclaimed runs remain unclaimed, and ordinary user follow-ups do not inherit execution ownership. Formats 8–11 cannot request the option; formats 10 and 11 retain snapshots containing only the executions they understand. Initial work that has not reached the provider checks the original parent/task and Stop fences, and waits when compatible owning policy code is unavailable. Restoring code must pass those checks again. This is the existing startup admission path, not recovery or replay of uncertain native I/O.

Format 13 adds the routing result `{ type: "needs-approval", summary, plan }`. The summary is trimmed, nonempty and at most 1,000 characters; `plan` is the same bounded domain plan used by `augment`. The plugin cannot supply an approval, principal, digest or expiry. The host captures the original binding, handler contract, complete routing input, canonical plan and relevant semantic state, and sets a 24-hour expiry. The first slice accepts proposals only for an ordinary `message.dispatch` to an existing thread using `start_immediately` or `queue_after_active`. Thread-creation messages, steering, restart, deferred starts, app-owned subagent sources and run-requiring agent sends cannot request this proposal. Formats 1–12 retain their routing contract. Automatic continuation has its own format-14 approval contract below; it does not invoke inbound routing.

A proposal commits its pending host record, source command receipt and visible host observation. The proposed message, run, child work, domain changes and outbox jobs remain inert. The source receipt proves that the proposal was saved; it does not prove execution or provider delivery. Approval and decline are separate authenticated host commands with exact request recovery. Approval checks current authorization, mode ceilings, binding, target lifecycle, owned work and domain state before recompiling the stored plan with its original command ID, logical time and allocated identities. It never invokes the routing callback again. Approval status, the source message plan, domain write and outbox work commit together under a pending-status compare-and-set. Reusing an approval response request recovers the original outcome.

Unrelated streaming events do not invalidate a pending proposal: the durable check compares relevant semantic state, while fresh core revisions fence only the final preparation-to-commit race. Changed binding or relevant work makes the proposal stale. Missing or incompatible required policy code leaves it pending; restored compatible code may validate it again. Decline, expiry and Stop do not need plugin code, and Stop cancels pending proposals without creating their work. Host-owned summary and status remain available when a plugin view is absent. These guarantees do not add provider resend after uncertain external I/O.

An accepted interruption is an attempt-scoped host obligation, committed with the policy decision and its receipt. Delivery still checks its persisted marker, immutable execution ownership, native destination and live runtime incarnation. Later parent Stop or missing plugin code does not revoke cleanup already accepted for that target. A completed turn, replacement attempt or replaced provider process makes the old obligation inert. This does not place a run-wide Stop marker, hold the child queue, settle background work or restart a provider. Normal provider terminal events determine the outcome; acceptance and a timed-out request are not confirmation that execution ended.

Exact interruption requires an explicit adapter implementation. Codex supports the direct native-turn path; goal and capacity-continuation states are refused when precision cannot be established. Other adapters return unavailable rather than inheriting ordinary Stop behavior. Policy-owned restart and broader cancellation epochs remain subsequent work.

The independent `t3/thread-routing-fixture` producer exposes `./thread-routing` from `dist/federation/thread-routing-node/mf-manifest.json`. Its format-13 kind uses configuration `{ "delegate": true }`, records a routing observation, and requests a review child with initial execution key `initial` when the host has an active parent node. The fixture message `test-approval` proposes that plan for host approval; other fixture messages request exact enqueue, cancellation or interruption using captured ownership handles. It uses only public plugin imports. Build the feature producers as above, then run:

```sh
node apps/server/scripts/check-thread-routing-runtime.ts
```

This emitted proof loads the actual remote with host SDK/Effect identities and routes messages through Orchestrator and real SQLite. It checks initial execution provenance, child ownership and binding, exact enqueue/cancel with an unrelated user queue preserved, atomic domain state, receipt replay, and refusal rollback. Explicit effect-worker drains start the original child execution through a controlled provider adapter and deliver the remote's exact interrupt once, after which the unrelated user run starts normally. The proof delays the parent's native Stop, accepts another user request in the child, then drains delegated cleanup and verifies both user executions survive. It also reopens SQLite without plugin code and checks retained execution metadata, receipt replay, and actual Stop cleanup. The continuation daemon stays disabled; persisted events and deferred barriers determine progress. This confirmed fixture delivery does not establish exactly-once native I/O after an ambiguous transport or process failure. Separate integration cases cover follow-up interruption, replacement fences, and transaction rollback; adapter tests cover the native Codex target. These checks do not make a live provider or model call.

Approval cases in the same emitted proof check that pending proposals create no message, run, child work, domain write or outbox job, and that replaying the source receipt preserves the proposal. An observational counter on the remote verifies that approve, replay and response recovery never invoke its routing hook again. The approved domain write retains the original source command ID while referencing the approval commit's core sequence. A title change remains compatible. SQLite is then reopened without the plugin: approval stays pending, decline and Stop remain available, and restoring compatible code executes the retained proposal without another decision.

### Durable policy continuation

Format 9 allows a kind to declare a custom `continuation` alongside built-in or custom routing. The declaration names its handler and a domain in the same release, with a bounded `maxContinuations` from 1 through 32:

```ts
continuation: {
  type: "plugin",
  localId: "follow-up",
  contractVersion: "1",
  domainId: "workflow",
  maxContinuations: 2,
}
```

The implementation supplies a synchronous `continuation(input)` callback. Its `after-run-settled` input includes a copied, frozen terminal observation, the full selected binding, the domain snapshot, captured core revisions, stable logical time and allocated identities. The source evidence records its event/sequence, run/attempt, terminal status, bounded final answer and chain lineage. Its checkpoint field describes the original terminal event and can be null: the host separately waits for current checkpoint capture to settle before executing the callback. A completed run or a failure after execution started can produce an observation; an interrupted, cancelled or rolled-back run cannot. A failed preparation that never started execution is excluded because the host can retry that preparation using the same run identity.

Return one of these decisions:

| Decision                                                      | Result                                                                                                      |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `complete` with a `FeatureDomainPlan`                         | Commit domain state, events, allowed intents/jobs and a processed receipt; create no same-thread follow-up. |
| `continue` with a `FeatureDomainPlan` and `message: { text }` | Commit the plan and one host-owned follow-up on the same ordinary thread.                                   |
| `refused` with `unsupported` or `invalid-request`             | Record the fixed refusal without a follow-up or domain change.                                              |
| Format-14 `needs-approval` with `summary` and `decision`      | Retain a complete or continue decision as an inert host approval proposal.                                  |

For `needs-approval`, `decision` is exactly one of the `complete` or `continue` results above. Nested proposals and plugin-supplied approval, expiry, actor or execution identities are refused. The summary uses the routing proposal's bounds and the host supplies the same 24-hour expiry. Formats 9–13 continue to accept only their existing continuation outputs.

The text is nonempty, trimmed and bounded to 65,536 characters. There is no plugin-supplied recipient, actor, model, runtime mode, command ID or run ID for the same-thread follow-up. The host inherits the thread's model and modes, reapplies its current mode ceilings and uses ordinary message planning and the provider outbox. The continuation phase does not invoke inbound routing again: it already owns the domain decision for that message, and a second routing decision would require an explicit protocol for composing two transactional plans. Follow-up planning is internal host admission, not recursive public dispatch. Source observations from provider-native and app-owned subagent threads remain excluded; their continuation needs the parent's delegated-task lifecycle. Continuation plans cannot use `related-work.create`. Format-10 plans can control already owned child executions through the bounded enqueue/cancel protocol above; format 11 also admits exact active interruption. Either can accompany a `complete` decision that needs no same-thread follow-up.

#### Persistence and recovery

The source run transition and its observation are written in the same SQLite transaction. An observation is unique to its binding, run and phase; activation generation is a freshness fence, never a new work identity. Successful feature activation retains the declared continuation metadata so a bound thread can still record terminal evidence while its code is unavailable. Disabling or removing the remote parks work. Restoring compatible code makes unavailable or incompatible pending observations eligible immediately without spending their execution budget.

The worker claims an observation under an expiring lease. Plugin code and codecs execute before the SQL transaction and outside thread admission locks. Before committing, the host rechecks the claim, live generations, full binding, source run/attempt, Stop fence, domain/core revisions and thread lifecycle. Pending checkpoints, rollback I/O, unanswered requests, unread inputs and other existing host blockers prevent premature continuation. Missing or incompatible code parks a claim and refunds its attempt. Definitively superseded or invalidated sources are cancelled; they do not remain outstanding work that blocks rebinding indefinitely.

The domain plan, ordinary core events, provider outbox entries, command/domain receipts and processed observation receipt commit together. A complete decision can commit with no artificial core event. An expired or superseded claim cannot settle the row, and a crash after commit does not repeat the follow-up. The ledger retains processed and cancelled identities independently of the effect outbox's cleanup. Purging a deleted thread's conversation content also removes its observation payloads and receipts; the content-free Stop cutoff remains with the thread tombstone. This establishes one committed host decision per observation; it does not make external provider I/O exactly once or replay uncertain native I/O.

A continuation approval instead commits only the pending proposal, host observation and durable handoff receipt. It releases the worker lease; waiting for a person never repeats the callback or consumes retry attempts. The captured domain plan, jobs, child operations and possible follow-up stay inert. Approval revalidates the original source, current modes and chain ceiling, binding, domain snapshot and related work, then recompiles the captured decision without invoking either continuation or inbound routing. Its transaction records the approved plan, response receipt and exact follow-up run mapping together, preserving the original command, logical time, allocated identities and chain budget. Unrelated presentation changes do not stale the proposal. Archive, snooze, explicit settlement and pending checkpoint, rollback, runtime or secret requests return `busy` and leave approval pending until the host is ready. Missing or incompatible required code also leaves approval pending; decline, expiry and Stop remain available without that code. Existing persisted routing proposals remain readable through the same host approval controls.

Stop cancels open observations in the same transaction, including when there is no active run and the command produces no core events. A retained run-ordinal cutoff prevents a late update for an older run from creating fresh work after Stop. Rebinding treats open observations as outstanding work; Stop makes them cancellable even if the plugin is unavailable. New explicit user work can supersede an older pending source. Archive, snooze and explicit settlement remain host lifecycle gates.

The first durable terminal observation captures the chain's origin and maximum. Each accepted follow-up records its exact resulting run ID; the next observation derives its lineage from that receipt and increments the depth. The effective limit is the smaller of the captured ceiling and the current declaration's ceiling. Reload, restart and a changed declaration cannot increase the captured budget or reset an existing chain. A plugin can still return `complete` at the limit. A request to continue beyond it is an invalid decision.

#### Emitted fixture

The independent `t3/thread-continuation-fixture` producer exposes `./thread-continuation` from `dist/federation/thread-continuation-node/mf-manifest.json`. Its format-14 kind retains ordinary behavior with `{ "followups": 1 }` and requests approval with `{ "followups": 1, "requireApproval": true }`; the host ceiling is two. Its routing and continuation callbacks share a domain, making unintended recursive routing visible in the state. Build the feature producers as above, then run:

```sh
node apps/server/scripts/check-thread-continuation-runtime.ts
```

The proof loads the actual emitted remote with shared SDK/Effect identities, writes controlled terminal events through EventSink, closes and reopens SQLite without the code, exercises parking and core Stop, restores the remote and commits one follow-up. It then completes the chain without another message and reopens again to verify retained outcomes. Approval cases retain both a follow-up and a completion as inert proposals, release their worker leases and preserve the source lineage when separately approved. Counters exported by the remote verify that approval, response replay and recovery invoke neither callback. The proof also covers unrelated title changes, missing-code decline and Stop, compatible restoration and retained approval receipts after reopening SQLite. The provider worker is disabled and source completions are controlled fixtures: no provider or model call is made. Focused integration/store tests cover lease replacement, checkpoint/rollback gating, stale decisions, Stop races and transaction rollback.

These callbacks run in the trusted Node process. Synchronous APIs, frozen JSON and bounded plans constrain the protocol; they do not isolate plugin code or interrupt a callback that blocks JavaScript. Use the existing domain jobs for supported I/O. Custom Module Federation runtime plugins remain a separate loading/runtime mechanism and are not needed to implement this T3 policy hook.

### Combined policy composition and process recovery

After building the routing and continuation artifacts, run:

```sh
node apps/server/scripts/check-plugin-composition-runtime.ts
node apps/server/scripts/check-plugin-process-recovery.ts
```

The composition check loads both independently emitted policies into one host alongside ordinary chat. Separate fresh Node processes exercise forward and reversed artifact selection, then compare durable work identities and outcomes. It checks inert routing and continuation approvals, exactly one approved child or follow-up, decline without proposed work, receipt recovery without callback replay, and independent domain state. Removing the routing artifact preserves its binding and history while the continuation policy and host Stop remain usable. Restoring it cannot revive stopped work; a late terminal event remains cancelled and unclaimable. An additional baseline dispatches ordinary chat with no selected artifacts.

The recovery check serves the continuation artifact to five successive Node processes sharing one SQLite database. A fixture provider completes the two source runs. The parent sends `SIGKILL` to its child at four milestones: committed terminal observations, validated decisions awaiting commit under worker leases, a committed inert approval proposal, and an approval committed before the simulated client receives its response. A controlled clock checks that a fresh worker leaves both leases alone just before expiry and reclaims both observations at expiry. Fresh processes retain the original follow-up messages, queued provider starts, and response receipts. Approval recovery returns the original receipt without invoking the policy again.

### Packaged application composition

Include `--composition` with the feature selection used to build the desktop package. It adds the two independently emitted context contributors and the routing and continuation policies; the existing composer selection supplies the layout and draft action. The packaged workflow runs a separate combined scenario:

```sh
xvfb-run -a node scripts/smoke-desktop-app.ts \
  --executable /path/to/linux-unpacked/t3code \
  --federated-provider-fixture --composer-plugins --feature-index-smoke \
  --feature-composition-smoke --artifacts-dir /path/to/composition-evidence
```

The runner owns a fresh test home and the artifact servers. It uses the fixture provider's explicit `fixture://conformance` endpoint, which supports deterministic start, steering, completion and interruption through the public provider adapter. Other fixture endpoints remain registration-only. Provider output records the input actually received by the adapter, including prepared inline context; the user's persisted message remains unchanged.

The scenario configures ordinary, routing and continuation threads through authenticated public APIs and drives the actual composer and host approval controls. It exercises context delivery and source changes, policy approvals, and the index helper's committed subscription updates while a provider turn is active. Pending continuation approvals remain visible while the real Chat settings cycle through every activity mode; continuation approve/decline and routing approval run in Zen mode. Navigation preserves the pending proposal without creating work, then restores committed helper state without restarting it or losing the retained draft. Read-only SQLite evidence correlates delivery plans and settlement with the actual threads, runs, messages, approval decisions and follow-up work.

Policy approval notices append after the current transcript when first created, including approvals requested after earlier runs. Responding to a proposal preserves its existing notice identity and position. This lets the live client receive the new decision without weakening its protection against obsolete history outside the retained window. The notices remain thread-scoped; they do not acquire execution ownership.

This is a controlled-provider proof in packaged Linux Electron. It does not claim behavior from a live model, exactly-once external effects, a new crash-recovery boundary, or support for other packaged/native targets. The separate policy and context checkers retain their more exhaustive failure and recovery cases.

## Per-instance provider preparation

A format 2 release can prepare an existing provider without owning a driver. Set `optIn: true` on the declaration and export a matching web preparation with its local ID and label. The web and desktop provider editor offers it under **Setup → Provider preparation** when the server and client loaded the same release. The default is **Off**. Managed policy still applies. A release can declare one opt-in preparation for a given driver alongside its global hooks.

Use `presets: true` and a Node `listPresets({ stateDir })` callback for server-managed choices. On startup T3 gives the callback a second to return up to 64 public IDs and labels. A missing, invalid or duplicate list leaves no selectable presets. Publish only information all clients may see. Restart the server to refresh the list. An optional web `emptyDescription` can explain how to configure the server.

The editor writes a single non-sensitive `T3CODE_PROVIDER_PREPARATION` entry containing the plugin ID, or `pluginId#presetId` for a preset. T3 verifies the selection, strips that entry before launch and passes the chosen ID to `prepare`. Keep secrets and destination policy in the Node implementation. Optional web environment fields can edit only declared non-sensitive variables. The server validates patch fields and driver configuration again. Changing the prepared configuration changes the native continuation identity.

An optional `catalog` patch supplies the one-based endpoint position and allowed model IDs. T3 intersects those IDs with each driver snapshot and reports the endpoint and matching model count for that selection. This records a startup observation. Driver readiness, account limits and per-model capabilities still govern generation. Disable and re-enable the instance to retry startup. An absent selected plugin or preset makes that instance unavailable. Select **Off** explicitly before uninstalling or moving to a host without opt-in support. Mobile uses server snapshots and has no dedicated preparation editor.

## Browser and secret provider extension boundary

The pilot loads independent Node secret-provider artifacts through Module Federation before
settings validation and provider hydration. Set `T3CODE_SECRET_PROVIDER_PLUGINS` to a format-1
secret-provider selection for the owning server. Its selected release supplies public field and
reference metadata; its Node artifact supplies the driver. Settings and client configuration use
the existing transport, and the resolver calls the loaded driver directly. The configured provider
IDs and references keep their existing format. Selection changes take effect on server restart.

Build and exercise the independent vault fixture with:

```bash
vp run --filter @t3tools/secret-provider-fixture build:federation
node apps/server/scripts/check-federated-secret-provider.ts
```

The checker uses synthetic credentials, persistent isolated settings and the real provider
instance registry. It checks selected, disabled, missing, incompatible and restored artifacts;
retained ownership/configuration/references; public configuration redaction; existing local
credentials and 1Password configuration; and refusal to reuse a closed catalog's cached value.
The fixture has no private host imports. The generic Settings browser test configures the fixture,
retains a failed save, selects its reference and preserves that reference across unavailability.

The pilot's `web` artifacts contribute to T3's interface. The browser toolbar now accepts a
`browser.toolbar` contribution through the existing UI selection. The public browser controller
dispatches navigation and reload through the current native or streamed preview route. It checks
live target selection, connection, visibility, operate permission and control ownership. A successful
receipt means the action was dispatched; it does not claim that navigation completed.

The browser remote can also contribute ordered menu actions and auxiliary panels. The host
keeps the address bar, navigation controls and preview surface mounted when panels open.

A selected release can declare `browser.navigation.deny` with up to 64 canonical HTTP(S)
origins per rule and 1,024 distinct origins per distribution. The renderer, desktop main
process and server each read their own distribution selection. Configure the executing
host when a client previews a remote environment. The host evaluates the origin locally
and can refuse a request before its ordinary authorization and control checks complete.

| Execution site                | Enforced behavior                                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preview renderer              | Refuses address-bar submissions, discovered server URLs and extension navigation before dispatch.                                                                                                                                       |
| Desktop Electron guest        | Refuses direct navigation, page or frame navigation events, server redirects and popup destinations. Permission checks use the requesting origin. Managed download sessions cancel items whose redirect chain includes a denied origin. |
| Server-owned headless browser | Routes intercepted document requests through the origin check before navigation. Refuses adoption of popups at denied origins. Cancels and deletes denied downloads before the host retains or publishes them.                          |

Playwright routing covers the initial request in a redirect chain. Service-worker-handled
requests and engine permission decisions require separate interception mechanisms on headless
Chromium. Popup adoption and download retention occur after the browser signals the event.
A renderer connected to a remote server advertises only the navigation and reload actions
already supported by the selected target.

Build and stage the three UI fixtures using the composer commands above. Select the browser fixture
before starting or rebuilding the web app:

```sh
export T3CODE_UI_PLUGINS="$(node --input-type=module <<'JS'
import { browserActionRelease } from './packages/plugin-browser-action/src/release.ts';
console.log(JSON.stringify({
  format: 1,
  plugins: [{ enabled: true, release: browserActionRelease() }],
}));
JS
)"
vp run dev --home-dir /tmp/t3-browser-plugin-pilot
```

This example selects only the browser fixture. To combine fixtures, add its release to the existing
selection's `plugins` array. **Open fixture** and **Reload** appear in the existing
preview chrome when the host surface is available. Original navigation, Stop and picture-in-picture
controls remain available if a contribution fails. The surface does not expose raw page, preload,
CDP or Electron objects. Standalone desktop guests shown in a remote web client cannot borrow that
client's local desktop bridge; the native mobile client does not load these renderer contributions.

After staging, run the independent artifact proof:

```sh
cd apps/web
vp test run --config test/browser-ui.vite.config.ts
```

This loads emitted manifests and chunks in Chromium, verifies shared module identities and uses the
real host toolbar with controlled native and stream transports. It exercises stale target/control,
disconnect, hidden surface, contribution removal and render failure. The read-only catalog
leaves writable credential stores and existing credentials in place.

Prove browser fill with an independently built vault artifact and the actual desktop and server
browser paths. Cover preview behavior, target changes during approval, one-use consumption, lost
replies, reference preservation and redaction. Prove write and refresh flows separately. Chrome
extension compatibility requires a run with the exact packaged browser and extension. See the
[extension design](https://chatgpt.com/space/page_924153ab19408191a044e9794562c481).

### Packaged policy lifecycle across restarts

Add `--feature-policy-lifecycle-smoke` to the combined command above to keep the same isolated home across three application and backend processes. The runner records each process identity and changes only the selected routing artifact's Node entry: available, missing, then restored. The release descriptor and persisted policy bindings remain present. Automatic continuation after server updates is disabled because the controlled provider does not support native-session resume.

The first process creates a held parent and owned child, queues one exact child execution, and leaves routing approval proposals pending. The missing-code process proves that the queued execution remains unstarted before host Stop cancels it and the owner's pending proposal. Separate empty threads establish code-independent decline and an approval refusal that preserves the untouched proposal. The restored process approves that proposal into exactly one built-in child and verifies that stopped and declined work remains inert. Host approval cards and the composer's Stop control are driven in the packaged renderer. The composer must offer Stop when only held queued work and proposals remain, with no live run of the thread's own.

Each phase records public thread projections, approval records, and screenshots under `policy-lifecycle`. The snapshot before Stop shows the accepted turns cancelled by recovery and the original queued run still held with its prompt intact. After Stop and after restoration, the runner checks that the same run and proposal remain cancelled and that the undelivered prompt is absent from the transcript. The fixture provider's replies identify which runs received a provider turn.

### 1Password Node artifact

Build with `vp run --filter @t3tools/secret-provider-onepassword build:federation` and serve the
contents of `packages/secret-provider-onepassword/dist/federation/node` from a trusted artifact
host. Use the manifest URL to generate the release selection before starting the server.

```sh
export T3CODE_SECRET_PROVIDER_PLUGINS="$(node --input-type=module - 'https://artifacts.example.com/mf-manifest.json' <<'JS'
import { onePasswordRelease } from './packages/secret-provider-onepassword/src/release.ts';
console.log(JSON.stringify({
  format: 1,
  plugins: [{ enabled: true, release: onePasswordRelease(process.argv[2]) }],
}));
JS
)"
```

The `t3/builtin` owner can select a replacement for `one_password` using the same local ID.
Selections from third-party owners cannot claim that slot. Add the release to the existing `plugins`
array if the server already selects other secret plugins. The artifact runs code on the server.

The existing [1Password setup](../user/secrets.md#connect-1password) applies. The slot keeps its
Settings form, saved provider IDs, and references. If the selection omits `one_password`, the
bundled driver runs. If the selected release is disabled or its artifact is missing or incompatible,
the slot is unavailable and retains its saved settings. Remove the release and restart to use the
bundled driver again.

The federation workflow runs `node apps/server/scripts/check-federated-onepassword.ts` against the
emitted artifact using a synthetic `op` on PATH. Build the secret provider fixture too to exercise
release mismatch.

## Remaining limits

The cumulative implementation includes full composer/editor composition, draft codecs, scoped services and commands, installed distributions, broader generation and task contracts, and durable replacement routing. Published proofs cover emitted Node/SQLite recovery, Chromium, packaged Linux Electron, unsigned Windows x64 and macOS arm64 desktop packages, Linux arm64 SEA, and an isolated Expo iPhone fixture. The [#233 federation/Linux run](https://github.com/ScriptedAlchemy/t3code/actions/runs/47322818079) and [#248 federation/Linux run](https://github.com/ScriptedAlchemy/t3code/actions/runs/47322837205) are preceding cumulative checkpoints. Every result applies to its recorded revision and target; each completion candidate needs its own combined-artifact checks and review.

Remaining acceptance includes a configured real model choosing an installed plugin tool; authenticated designated 1Password canaries and browser fill, with native unlock observed separately; and permission-bearing Peekaboo capture, input and re-observation with interactive local/remote viewing. Native production bundles and actual iOS/Android interactions have separate workflow gates described below; signed production distribution requires its own release evidence. The documented ownership and browser-engine limits still apply. Pinned releases with drain/restart remain the supported update policy; seamless live replacement, plugin publisher signatures, code isolation, a marketplace, and production ports of every fork feature remain outside this pilot.

## Declared feature service dependencies

Feature release format `17` adds `providedServices`, `requiredServices`, and `optionalServices` to the existing feature runtime. Each declaration names a local alias and an exact token `{ id, version, scope, target }`. Dependencies also name the permitted provider plugin IDs. The host admits exactly one matching provider; it does not choose a winner by selection order. Missing or incompatible required services, ambiguous bindings, cycles (including present optional edges), and failed provider acquisition make the dependent feature unavailable. Optional dependencies whose provider is unavailable resolve to `{ status: "absent" }`.

Authors define codecs with `defineFeatureService`, export factories with `implementFeatureService`, and capture declared dependencies with `resolveFeatureService` during activation or service acquisition. Factories own their resources in the plugin's activation scope. Each call receives a host-created `FeatureServiceInvocation`: `environment`, `project`, or `thread` limits which scope identifiers the handler receives. A nested call can narrow that context further, but cannot widen it. Service tokens use exact version matching; the host does not infer codec compatibility or negotiate semantic-version ranges.

Node extensions execute as trusted code in the host process and can deliberately replace public Effect contexts. Scoped service calls follow that cooperation contract. Remote request authorization remains at the generic operation transport.

The runtime loads and validates definitions before freezing the dependency plan. Providers activate before consumers, workers remain parked until all registry finalization completes, and captured service bindings refuse calls before readiness or after shutdown. Teardown closes consumers before providers. A consumer never imports another plugin's private remote exports. Calls within the Node host use the resolved binding; a web service that needs server data continues through the generic authorized operation and stream transport.

The pure planner lives in `@t3tools/plugin-api/feature-dependency-plan` so the Node host and the web client plan with the same ordering, cycle detection, missing-provider and duplicate rules. Each host validates exported factories against its own target, so a `web` dependency is satisfied only by a `web` provider and a `node` factory is never admitted in the browser. A provided service must ship an artifact for its own target.

The React Native host admits `native`-target services through its separate native release contract. Native release format `2` supports providers and declared dependencies when the installed binary advertises `services.scoped.v1`; format `1` pages remain supported. Native artifacts must match the installed runtime and capabilities described below. The Nitro client has no compatible federation runtime.

The independently built fixture containers in `@t3tools/plugin-thread-context` demonstrate the boundary. Build the package with its existing `build:federation` task, then run the following commands in separate processes so each order starts with a cold federation cache:

```sh
node apps/server/scripts/check-feature-services-runtime.ts --order forward
node apps/server/scripts/check-feature-services-runtime.ts --order reverse
```

These checks serve two distinct emitted artifact directories, verify shared SDK and Effect identity, refuse activation-time calls, resolve an explicitly absent optional service, and invoke the required service through the normal operation authorization path against a temporary SQLite database. They check project scope narrowing, caller identity, required-service absence and version mismatch, retained canonical project/thread reads, and dependent-before-provider cleanup. Focused planner and runtime tests also cover ambiguous providers, cycles, failed acquisition cleanup, nested typed service composition, and a blocked registry-finalization window.

### Web services

A feature release's `web` artifact exports its `web` service implementations next to its UI contributions, and a service-only release needs no contribution. The web client plans with the shared planner and acquires each provider inside an Effect scope owned by the mounted owner: `environment` maps to the connected environment, `project` to the active project route, and `thread` to the mounted thread. Provider finalizers run in reverse when the owner changes, on disconnect, and on plugin unload. A contribution reaches its resolved services through `useFeatureClient().service(pluginId, localId, definition, input)`, where `localId` is the alias the plugin declared.

If a provider is missing, the graph has a cycle, or acquisition fails, the consuming contribution is withheld and the composer names it with a translated reason while the rest of the app keeps working. Web and the desktop Electron renderer share this runtime. Build the fixtures with `build:federation`, stage them with `node scripts/stage-feature-federation.ts`, then run the browser proof from `apps/web`:

```sh
vp test run --config test/feature-web-services.vite.config.ts
```

It proves the consumer calls its provider through the scoped service, that the thread-scoped service is finalized and re-acquired on thread switch, and that a missing provider withholds the consumer with a visible reason. This fixture does not exercise native service execution or a live provider conversation.

## Native mobile UI releases

The real mobile app accepts a distribution-owned `EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS`
selection at build or Metro startup. Without it, the app keeps its normal Expo entry and
bundling path. Selected native releases use `@t3tools/plugin-api/native`, a public contract
with no DOM imports. The host checks the exact API, React, React Native, Effect and installed
Expo `runtimeVersion`, supported platform and installed capabilities before fetching an
artifact. A remote must share the host's SDK and runtime objects. Adding a native module
still requires a new binary; an artifact cannot extend the compiled capability set.

Native services use the shared dependency planner and client service container. Providers
may ship without pages. A page calls a declared dependency through
`useNativePage().service(localId, definition, input, options)`, with its captured
environment/project/thread scope. Provider and consumer codecs apply at the binding,
and nested calls can only narrow the caller's scope. Mounted pages in the same scope
share provider instances; the final page lease releases them. Disposing a page cancels
its pending calls and acquisition, while cancelling one caller leaves other calls on
that page usable. Plugin selection disposal releases every provider.

The separate `server.read.v1` capability lets a native page call
`useNativePage().readServer(operation, input, { signal })`. The host uses its existing
authenticated environment connection and admits only matching read operations from the Node
release with the same plugin, release and API identity. The mounted route supplies the scope,
so Settings pages without a project cannot read, and a thread page can only narrow to its
own project. Closing or disabling the route cancels reads; a connection or server generation
change discards outstanding replies without retrying. The server checks read permission and
scope. This bridge does not expose credentials, arbitrary RPCs, writes, subscriptions or
direct storage access to native services.

Build the independent native contract fixture from the repository root:

```sh
node apps/mobile/scripts/federation-cli.cjs bundle-mf-remote \
  --project-root scripts/fixtures/native-federation --platform ios --dev false \
  --max-workers 2 --output artifacts/native-contract
node scripts/fixtures/native-federation/selection.mjs \
  https://artifacts.example.com/native-contract/ios/mf-manifest.json \
  INSTALLED_RUNTIME_VERSION ios > native-selection.json
```

Serve the complete platform output, including its manifest and exposed bundles, from a
trusted HTTPS origin. HTTP loopback is supported for local simulation. Set
`EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS` to the generated JSON before starting Metro or running
Expo prebuild. Use the installed app's exact runtime version; `development` is accepted
only when a development runtime has no Expo runtime version. Generate a platform-specific
selection for Android and serve its Android output.

To exercise the bridge, build the page remote with
`EXPO_PUBLIC_T3_NATIVE_FIXTURE_SERVER_READ=1` and append `--server-read` to the selection
command. Build the unmodified service remote with `T3_NATIVE_FIXTURE_TARGET=services`
and serve its platform output at `services/` under the page manifest. Run the isolated
server with the `transactionRelease` selection from the independently emitted
`transaction-node` artifact. On a seeded thread, save a distinctive note with the transaction
fixture's `remember` command (a new collection starts at revision `0`). Open **Federated
notes** from that thread's composer and tap **Read server project note**. The page should
display the stored note, while **Read scoped note** still uses the separate native service.

The selected build uses the pinned adapter's dedicated host command:

```sh
cd apps/mobile
vp run bundle:federation --platform ios \
  --bundle-output ../../artifacts/native-host/main.jsbundle \
  --assets-dest ../../artifacts/native-host/assets
```

The Expo config plugin selects this command for embedded iOS and Android release bundles,
preserving the platform's asset and Hermes build steps. Ordinary `expo export` intentionally
rejects a selected build because that command disables federation in the pinned adapter.
An app without a selection continues to use normal Expo export. Keep the exact Metro peer
pins aligned with the installed Expo release: the adapter's older default peer cannot read
Expo 58's source maps. The native Babel adapter removes only the browser ESM loader that
Hermes cannot parse; native artifacts still use Metro's bundle loader and nested imports.

Selected pages appear in Settings and, when declared, the existing thread composer's menu.
The host owns page and sheet navigation, Back, deep links, bounded serializable route
parameters and page restoration. Sheets preserve the page behind them. Missing or
incompatible releases retain an unavailable saved view. A page can insert text or relative
workspace-file tokens into its captured ordinary thread draft through the native context
serializer. It cannot send a turn. Draft edits, scope changes, release removal and page
disposal revoke retained insertion callbacks; synthetic new drafts and queued-edit drafts
do not offer these entries. A cold-restored page waits for its exact thread, project and
persisted draft before capturing its insertion lease. Later hydration cannot revive a
previously revoked lease.

`node apps/mobile/scripts/check-federation-bundles.mjs` builds an independent native remote,
the real selected mobile host and the default Expo app, then compiles the output with
Hermes. The native federation workflow runs this gate for iOS and Android, with targeted
admission, lifecycle, route, semantic-token and native-template tests.

The same workflow separately builds the actual unsigned T3 Code dev clients and runs
`scripts/check-native-federation-device.ts` on an owned iPhone simulator and Android emulator.
To reproduce either interaction gate with the pinned toolchain and a disposable, booted
device on the corresponding platform:

```sh
node scripts/mobile-native-client.ts ensure ios "$SIMULATOR_UDID"
node scripts/check-native-federation-device.ts \
  --platform ios --device "$SIMULATOR_UDID" --out artifacts/native-federation-device

node scripts/mobile-native-client.ts ensure android "$ANDROID_SERIAL"
node scripts/check-native-federation-device.ts \
  --platform android --device "$ANDROID_SERIAL" --out artifacts/native-federation-device
```

This harness owns an isolated T3 server and independently built native page and service
remotes. Native taps and public OS links exercise Settings and composer entries, scoped
pages and sheets, a thread-scoped service result, Back, semantic text/file insertion and
an unchanged unrelated draft. Bare OS termination
and launch exercise persisted page restoration without an incoming deep link, insertion
from the restored mount, and missing, mismatched and restored remote releases. Read-only
receipts, screenshots, process identities and remote request records are retained in the
CI artifacts. The Android run owns only its exact device's loopback port forwards and
observes natural persistence through a native directory watcher before independently
reading the saved draft over ADB. The proofs use a controlled provider and development
binaries; they do not establish live model behavior or signed distribution. The isolated
Expo fixture and production-bundle checks retain their narrower scopes.

## Installed distributions

### Offer feature plugins from a separate repository

Only offer code you trust to run with T3 Code's permissions. A SHA-256 pin binds a reviewed
release to its files. The host runs the plugin in its own process.

1. [Export the SDK](#export-the-public-feature-build-inputs) for the plugin repository.
   Build the Node remote and any browser remote with Rslib and Module Federation.
   Use the SDK's shared dependencies and the same release ID for both targets.
2. Put each build under `dist/node/` or `dist/web/` with its own `mf-manifest.json`.
   Write the feature release descriptor to `release.json` outside `dist/`.
3. For JavaScript that runs on every supported host, create one portable upload.

   ```sh
   node "$SDK/pack-plugin-distribution.mjs" \
     --release release.json --files dist --output upload \
     --platform portable --min-napi 8
   ```

   In the T3 checkout, use `vp run plugins:pack` with the same flags.
   For a platform-specific build, use flags such as `--platform darwin --arch arm64`
   or `--platform linux --arch x64 --libc glibc`. Include declared helpers and workers
   under `dist/resources/` only in platform-specific builds. Set the minimum Node-API
   version to the one your build requires.

4. Publish the contents of `upload/` unchanged on an HTTPS server. Use a versioned directory
   with direct links to the manifest and its sibling artifact tree. Avoid release pages that
   redirect to a download, require credentials, or rewrite files.
5. Add the printed plugin ID, release ID, and manifest SHA-256 to the fork's
   [registry](../../apps/server/src/plugins/registry.json). Replace the example URL and digest
   below with your own. Each plugin ID can appear once.

   ```json
   {
     "format": 1,
     "plugins": [
       {
         "pluginId": "example/notes",
         "releaseId": "v1",
         "name": "Notes",
         "description": "Attach notes to a thread.",
         "manifest": "https://plugins.example.org/notes/v1/federation-artifacts.json",
         "sha256": "REPLACE_WITH_THE_64_LOWERCASE_HEX_DIGITS_FROM_THE_PACKER",
         "enabledByDefault": false
       }
     ]
   }
   ```

6. Rebuild the fork to ship the catalog. To test a different catalog without a rebuild,
   set `T3CODE_PLUGIN_REGISTRY` to its absolute path before starting T3. For local tests,
   the manifest can use HTTP on `127.0.0.1` or `[::1]`. Leave `T3CODE_FEATURE_PLUGINS`,
   `T3CODE_PLUGIN_ARTIFACT_STORE`, and `T3CODE_PLUGIN_ARTIFACT_LOCK` unset.
   Packaged selections can coexist with the registry under separate plugin IDs.
7. As an environment maintainer, open **Settings → Maintenance → Plugins** and choose
   **View plugins**. Confirm the release and publisher. T3 downloads and verifies the
   selection immediately. Restart the server and reload the client to activate it.
   To disable it, turn off the switch and restart again.

Set `enabledByDefault` to `true` only for trusted releases you want the server to fetch
on startup. An explicit opt-out survives updates. An explicit opt-in applies to one manifest
digest. When you replace that digest, ask users to enable the new release.

A verified installation works offline. Disabling it preserves cached files and plugin state.
If a plugin prevents startup, set `T3CODE_FEATURE_PLUGINS` to an empty string for a recovery
launch. Remove the failing registry entry before restoring the normal launch configuration.

The local web origin and Electron's primary backend serve the active browser code.
Pairing another environment does not load its JavaScript into the client. Configure the
client's own host with a matching release for cross-environment UI. Native mobile contributions
use the [mobile distribution process](#native-mobile-ui-releases) separately.

### Install a pinned feature release

Get the HTTPS URL and the SHA-256 of the exact `federation-artifacts.json` file through a trusted
release channel. Run the installer with the Node runtime you plan to use for Node workers.

```sh
node scripts/install-plugin-artifacts.ts \
  --manifest https://plugins.example.org/releases/v1/federation-artifacts.json \
  --sha256 "$TRUSTED_MANIFEST_SHA256" --output ./release-v1
```

Use a new output directory for each release. The installer selects one variant by the execution
host's operating system, architecture, Linux libc, and Node-API version. It supports macOS,
Linux, and Windows on arm64 and x64. Linux publishers can supply glibc and musl variants.
Each variant needs a Node artifact. Browser artifacts, resources, and project workers are
optional. Windows does not support native project workers.

Publish `federation-artifacts.json` alongside `plugin-artifacts/`. Use direct URLs without
credentials, query strings, or redirects. The installer downloads and verifies the selected inventory
and files, then renames the completed directory into place.

If the release includes browser assets, serve `public/` to clients. Keep the manifest and
`plugin-artifacts/` on the server. Set
`T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE` to the installed `plugin-artifacts/` directory to use
its selection and lock. Rerun the same command offline to verify the installed release.

### Package a CLI archive with plugins

Set `T3CODE_PLUGIN_ARTIFACT_STORE` to the installed store. Before building the web client, export
the catalog strings from the `environment` object in the store's `selection.json`. A pinned
feature release supplies `T3CODE_FEATURE_PLUGINS`. The web build uses these strings to select its
plugins at startup.

Run `node scripts/build-cli-archive.ts` with the same store and selections. The archive builder
verifies the selected releases against the target platform and architecture. It copies their
browser files into `client/federation/installed/` and puts the locked store beside the executable.
The executable discovers the store on launch and copies verified files into its writable state
directory as needed. The standalone executable and Electron use their bundled Node runtime to
launch verified plugin scripts and Node workers. Native addons must support that execution host's
Node-API version.

Include the plugin's required license texts and notices in its inventory so they travel with the
verified files. For macOS notarization, sign native libraries before inventorying the signed bytes.

### Prepare local files

A distribution can select complete local artifact sets instead of requiring a producer HTTP
server. Build the producer independently, place its Node and browser output in separate `node/`
and `web/` directories, and prepare the immutable inventory and release selection:

```sh
node scripts/install-plugin-artifacts.ts \
  --release release.json --files artifact-files --store plugin-artifacts \
  --platform linux --arch x64 \
  --node node/mf-manifest.json --web web/mf-manifest.json > prepared.json
```

The output contains the release descriptor, with its immutable application-origin browser path,
and the corresponding distribution lock. Select that descriptor through the existing provider,
feature, UI, or secret-provider selection. Set `T3CODE_PLUGIN_ARTIFACT_STORE` to the prepared store
and `T3CODE_PLUGIN_ARTIFACT_LOCK` to the output's `lock` JSON. A `lock.json` in the store can supply
the same lock when the environment value is absent. Combine lock entries when selecting several
releases. The distribution owns this trusted selection; a content hash alone does not identify a
trusted publisher.

The server verifies the entire set before loading and serves leased Node bytes from a scoped
loopback origin established before application routes. The web build stages the verified browser
subtree under its existing application origin. Desktop packaging includes selected sets outside
ASAR together with a validated selection bound to the artifact lock. A normal packaged launch
restores the provider, feature, UI-policy and secret-provider selections without inheriting build
environment variables. Explicit runtime selections take precedence, including an empty value
that disables a packaged catalog. A mismatched selection or lock fails startup. Startup copies
verified bytes to the server's writable cache so leases never modify the
signed resource tree. Helper resources resolve from the same leased set. Collection removes only
unselected, unleased immutable assets; credentials, provider homes and plugin data are untouched.
Code changes still restart the affected runtime, and persisted reader floors govern rollback.

`node apps/server/scripts/check-installed-artifacts.ts` checks the actual emitted provider in two
fresh hosts without launch selections, including a restart after removal of the producer store.
It requires the provider fixture's independently built Node and browser artifacts. Packaged and native targets
still require their own runtime evidence.

A deployment-owned descriptor selects UI releases. Use the [host registry](#offer-feature-plugins-from-a-separate-repository) for feature releases with a Node remote. Provider releases keep their own server selection.

## Export the public feature build inputs

After a full isolated pnpm install, run the following command at the T3 root.
Choose a new directory on the same build platform as the feature producer.

```sh
node scripts/export-feature-sdk.ts "$OUTPUT/feature-sdk"
```

The export includes feature contracts, the plugin API, PR review types, installed
runtime and build dependencies, the artifact staging helper, and the distribution packer. Distribute it
through a trusted channel with relative symlinks preserved. A feature producer
can move the export and build without the host checkout. Regenerate it when
changing the host API, runtime versions, patches or target platform. The SDK
does not include a running host, a native feature addon or credentials. Qualify
the final release on each execution target with the matching Node or Electron
runtime. Provider and secret-provider development still use their own packages.

To distribute the export as one file, pack it with the host commit it was built from.

```sh
node scripts/pack-feature-sdk.ts "$OUTPUT/sdk-archive" --revision "$(git rev-parse HEAD)"
node scripts/check-feature-sdk-archive.ts "$OUTPUT"/sdk-archive/*.tgz
```

The packer writes an npm-style tarball with a single `package/` directory and a
`SHA256SUMS` file. The tarball's `package.json` names the platform and records
the revision as a `0.0.0-canary.<revision>` version. It is not a published
package. Entries are sorted and carry fixed owners, modes and times, so the same
installed tree produces the same bytes. The packer refuses an export that names
its own checkout. Long paths use PAX records, so a prebuilt-tarball uploader
such as pkg.pr.new can read the package from the file as is. `npm install` drops
its links, however. Download it, compare the hash, and extract it with
`tar -xzf` into a new directory. Pass
the extracted `package` directory as the SDK root. The check extracts the
archive, moves it twice, and builds a federated Node remote from each location.
Each build runs with an empty environment and fails any import from outside the
SDK. The two remote digests must match.
