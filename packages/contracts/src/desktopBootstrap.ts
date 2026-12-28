import * as Schema from "effect/Schema";

import { PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

// A supervisor must not restart a server refused by the state-directory owner.
export const SERVER_EXIT_CODE_STATE_DIR_OWNED = 78;
// A server the managed policy refused, so the desktop app blames the policy rather than the release.
export const SERVER_EXIT_CODE_MANAGED_POLICY = 77;
// The bundled server rejected the database's migration history. Retrying the same build cannot help.
export const SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE = 76;
// Another process took the port after the desktop app chose it.
export const SERVER_EXIT_CODE_PORT_IN_USE = 75;
// Someone pressed Restart. A crash or a database repair never exits with it, so the desktop app can
// load new plugin selections on request and keep the ones it started with otherwise.
export const SERVER_EXIT_CODE_RESTART_REQUESTED = 79;

/** The desktop app dispatches it on its page, and waits for the listeners, before it relaunches. */
export const DESKTOP_RELAUNCH_EVENT = "t3code:before-relaunch";

export const LocalProviderInstallPointer = Schema.Struct({
  format: Schema.Literal(1),
  lockSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  environment: Schema.Struct({ T3CODE_PROVIDER_PLUGINS: Schema.String }),
});
export type LocalProviderInstallPointer = typeof LocalProviderInstallPointer.Type;

/** An installed vault selection. Only the server reads it, so no launch message carries it. */
export const VaultInstallPointer = Schema.Struct({
  format: Schema.Literal(1),
  lockSha256: LocalProviderInstallPointer.fields.lockSha256,
  environment: Schema.Struct({ T3CODE_SECRET_PROVIDER_PLUGINS: Schema.String }),
});
export type VaultInstallPointer = typeof VaultInstallPointer.Type;

const FeatureDistributionPointer = Schema.Struct({
  format: Schema.Literal(1),
  lockSha256: LocalProviderInstallPointer.fields.lockSha256,
  environment: Schema.Struct({ T3CODE_FEATURE_PLUGINS: Schema.String }),
});

export const LocalFeatureInstallPointer = Schema.Union([
  FeatureDistributionPointer,
  Schema.Struct({
    format: Schema.Literal(2),
    lockSha256: LocalProviderInstallPointer.fields.lockSha256,
    enabled: Schema.Boolean,
    entries: Schema.optionalKey(Schema.Never),
    selectedEditor: Schema.optionalKey(Schema.Never),
    selectedReplacement: Schema.optionalKey(Schema.Never),
  }),
]);
export type LocalFeatureInstallPointer = typeof LocalFeatureInstallPointer.Type;

// Format 2 was also issued for a single pinned companion. Only a selection has entries.
export const FeatureInstallPointer = Schema.Union([
  LocalFeatureInstallPointer,
  Schema.Struct({
    format: Schema.Literal(2),
    lockSha256: Schema.optionalKey(Schema.Never),
    enabled: Schema.optionalKey(Schema.Never),
    entries: Schema.NonEmptyArray(LocalFeatureInstallPointer).check(Schema.isMaxLength(128)),
    selectedEditor: Schema.optionalKey(TrimmedNonEmptyString),
    selectedReplacement: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);
export type FeatureInstallPointer = typeof FeatureInstallPointer.Type;

export const ProviderInstallPointer = Schema.Union([
  LocalProviderInstallPointer,
  Schema.Struct({
    format: Schema.Literal(2),
    local: Schema.optionalKey(LocalProviderInstallPointer),
    remotes: Schema.Array(
      Schema.Struct({ source: Schema.String, enabled: Schema.Boolean, release: Schema.Unknown }),
    ).check(Schema.isMaxLength(128)),
  }),
]);
export type ProviderInstallPointer = typeof ProviderInstallPointer.Type;

export const DesktopPackagedPluginDefaults = Schema.Struct({
  appPath: TrimmedNonEmptyString,
  resourcesPath: TrimmedNonEmptyString,
});
export type DesktopPackagedPluginDefaults = typeof DesktopPackagedPluginDefaults.Type;

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  // Omit in WSL to use the Linux home instead of the mapped Windows directory.
  t3Home: Schema.optional(Schema.String),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  packagedPluginDefaults: Schema.optionalKey(DesktopPackagedPluginDefaults),
  featureActivation: Schema.optionalKey(
    Schema.Union([Schema.Literals(["none", "unreadable"]), FeatureInstallPointer]),
  ),
  providerActivation: Schema.optionalKey(
    Schema.Union([Schema.Literals(["none", "unreadable"]), ProviderInstallPointer]),
  ),
  // Left out by an earlier server of the same app launch, so the window does not run them either.
  // Allowing one takes effect with the relaunch, not when the server comes back after a crash.
  heldProviderPlugins: Schema.optionalKey(Schema.Array(Schema.String)),
  // Derives rotating tokens instead of trusting desktopBootstrapToken indefinitely; see @t3tools/shared/desktopBootstrapToken.
  desktopBootstrapSecret: Schema.optionalKey(Schema.String),
  // Fresh per launch. A backend without a control channel proves it holds this before it counts as ready; see @t3tools/shared/desktopReadinessProof.
  desktopReadinessSecret: Schema.optionalKey(Schema.String),
  // Absent means the backend must hydrate PATH, as WSL and older desktops require.
  shellEnvironmentPrepared: Schema.optionalKey(Schema.Boolean),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: PortSchema,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  otlpLogsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  // Whether the spawning desktop app can install updates when the server requests one.
  desktopAppUpdate: Schema.optionalKey(Schema.Boolean),
  desktopBrowserFd: Schema.optionalKey(PositiveInt),
  desktopBrowserControlFd: Schema.optionalKey(PositiveInt),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;

/** Subject of the session a desktop app uses on a T3 home that another app's server owns. */
export const DESKTOP_SHARED_HOME_SUBJECT = "desktop-shared-home";

/** Written to `<t3Home>/runtime` before update shutdown so the backend retains its managed tunnel. */
export const DESKTOP_UPDATE_RESTART_MARKER_FILE = "desktop-update-restart";

export const DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE = "desktop-update-in-progress";
export const DESKTOP_UPDATE_IN_PROGRESS_TTL_MS = 60_000;
