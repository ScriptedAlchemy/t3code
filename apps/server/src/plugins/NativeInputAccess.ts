import { EnvironmentId, IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  NativeInputAccessError,
  NativeInputAccessLevel,
  NativeInputExecutionHostId,
  type NativeInputAccessAction,
  type NativeInputAccessInput,
  type NativeInputAccessStatus,
} from "@t3tools/contracts/nativeInputAccess";
import {
  type FeatureInstallation,
  featureInstallationRoot,
  ProviderInstallationError,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import type * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import type * as FeaturePreviews from "./FeaturePreviews.ts";
import type { BeforeChange } from "./PluginCatalog.ts";
import { NATIVE_INPUT_ACCESS_FILE, nativeInputOf, nativeInputSelection } from "./NativeInput.ts";
import { holdFeatureSelectionLock } from "./pluginChangeLock.ts";

/** One user's consent on one execution Mac. Every change issues a new id. */
export interface NativeInputGrant {
  readonly id: string;
  readonly level: NativeInputAccessLevel;
  readonly grantedAt: string;
}

type LevelChange = Extract<NativeInputAccessAction, { action: "set-level" }>;
type ExecutionHost = NonNullable<NativeInputAccessStatus["executionHost"]>;

const SavedGrant = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    environmentId: EnvironmentId,
    executionHost: NativeInputExecutionHostId,
    id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)),
    level: NativeInputAccessLevel,
    grantedAt: IsoDateTime,
  }),
);
const decodeSaved = Schema.decodeUnknownEffect(SavedGrant);
const encodeSaved = Schema.encodeEffect(SavedGrant);

export class NativeInputAccess extends Context.Service<
  NativeInputAccess,
  {
    /** The saved grant, read at each use. Undefined denies every native input operation but Stop. */
    readonly current: () => NativeInputGrant | undefined;
    /** Null where no Mac and OS user can hold a grant. */
    readonly executionHost: Effect.Effect<ExecutionHost | null>;
    readonly enable: (
      confirmed: Pick<ExecutionHost, "environmentId" | "id">,
      retire: Effect.Effect<void>,
    ) => Effect.Effect<NativeInputGrant, NativeInputAccessError>;
    readonly pendingRestriction: () => NativeInputAccessStatus["pendingRestriction"];
    readonly companionDisabled: () => boolean;
    readonly disableCompanion: (
      retire: Effect.Effect<void>,
    ) => Effect.Effect<void, NativeInputAccessError>;
    readonly setLevel: (
      input: LevelChange,
      retire: Effect.Effect<void>,
    ) => Effect.Effect<NativeInputGrant, NativeInputAccessError>;
    readonly revoke: (retire: Effect.Effect<void>) => Effect.Effect<void, NativeInputAccessError>;
    /** Follows an uninstall from the command line, which only reaches the saved grant. */
    readonly revokeIfForgotten: (
      retire: Effect.Effect<void>,
    ) => Effect.Effect<void, NativeInputAccessError>;
  }
>()("t3/plugins/NativeInputAccess") {}

const LOCK_PATIENCE_MS = 5_000;
const IOPLATFORM_UUID = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const userId = yield* HostProcess.UserId;
  const hostname = yield* HostProcess.Hostname;
  const file = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
  const pendingFile = file + ".pending";
  const activationFile = path.join(yield* featureInstallationRoot(stateDir), "activation.json");
  const serial = yield* Semaphore.make(1);

  // The hardware UUID keeps a copied or migrated profile from carrying consent to another Mac.
  const executionHost = yield* Effect.cached(
    Effect.gen(function* () {
      if (platform !== "darwin" || userId === undefined) return null;
      const probe = yield* runner
        .run({
          command: "/usr/sbin/ioreg",
          args: ["-rd1", "-c", "IOPlatformExpertDevice"],
          timeout: "5 seconds",
          timeoutBehavior: "timedOutResult",
        })
        .pipe(Effect.option);
      const hardware = Option.getOrUndefined(probe);
      const uuid = hardware?.code === 0 ? IOPLATFORM_UUID.exec(hardware.stdout)?.[1] : undefined;
      if (uuid === undefined) return null;
      const id = yield* digest.digestHex(
        Digest.sha256,
        new TextEncoder().encode(
          ["t3-native-input-access", environmentId, String(userId), uuid.toUpperCase()].join("\0"),
        ),
      );
      return { environmentId, id, name: hostname } satisfies ExecutionHost;
    }),
  );

  const failure = (message: string) => new NativeInputAccessError({ message });
  const save = Effect.fn("NativeInputAccess.save")(
    function* (next: NativeInputGrant, host: ExecutionHost) {
      const text = yield* encodeSaved({
        version: 1,
        environmentId,
        executionHost: host.id,
        ...next,
      });
      const temp = yield* fs.makeTempFileScoped({
        directory: stateDir,
        prefix: ".native-input-access-",
      });
      yield* fs.writeFileString(temp, text);
      yield* fs.rename(temp, file);
      savedId = next.id;
    },
    Effect.scoped,
    Effect.tapError((error) => Effect.logWarning("Cannot save native input access", { error })),
  );

  let grant: NativeInputGrant | undefined;
  // The grant this server last read from or wrote to the file. A failed save leaves it behind `grant`.
  let savedId: string | undefined;
  let disabled = false;
  // Write the restriction first. A crash or failed replacement must never reload the old full grant.
  let pending = yield* fs.readFileString(pendingFile).pipe(
    Effect.match({
      onFailure: (error) => (error.reason._tag === "NotFound" ? undefined : ("revoke" as const)),
      onSuccess: (value) => (value === "observe" ? ("observe" as const) : ("revoke" as const)),
    }),
  );
  const saved = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSaved), Effect.option);
  if (Option.isSome(saved)) {
    const host = yield* executionHost;
    const {
      version: _version,
      environmentId: savedEnvironment,
      executionHost: savedHost,
      ...rest
    } = saved.value;
    if (host !== null && savedEnvironment === environmentId && savedHost === host.id) {
      grant = rest;
      savedId = rest.id;
    } else yield* Effect.logInfo("Ignoring native input access saved for another Mac or user.");
  }

  if (pending === "observe" && grant) grant = { ...grant, level: "observe" };
  else if (pending) {
    pending = "revoke";
    grant = undefined;
  }

  const requireHost = Effect.gen(function* () {
    const host = yield* executionHost;
    if (host === null)
      return yield* failure(
        "Computer Use access needs a macOS execution host with a signed-in user.",
      );
    return host;
  });
  const issue = (level: NativeInputAccessLevel, grantedAt: string) =>
    random.uuidV4().pipe(Effect.map((id): NativeInputGrant => ({ id, level, grantedAt })));

  // Restrictions take effect outside the write lock. They invalidate both queued requests and
  // a grant already being saved, even when the current level is still off or observe-only.
  let revision = 0;
  let savingFull = false;
  const changed = () =>
    failure("The execution Mac or access changed. Review it in Settings again.");

  // The command line changes the selection and removes access under this lock, so a check made here
  // still holds when the file is replaced.
  const withSelectionLock = <A, E>(expected: number, body: Effect.Effect<A, E>) =>
    holdFeatureSelectionLock(stateDir, LOCK_PATIENCE_MS, () => expected === revision).pipe(
      Effect.provideService(Path.Path, path),
      Effect.andThen(body),
      Effect.scoped,
    );
  // Every selection change replaces this file, so a disable and re-enable never looks unchanged.
  const selectionVersion = fs.stat(activationFile).pipe(
    Effect.map(
      ({ ino, mtime }) =>
        `${Option.getOrUndefined(ino)}:${Option.getOrUndefined(mtime)?.getTime()}`,
    ),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("none"),
    ),
  );
  const holdsSaved = fs.readFileString(file).pipe(
    Effect.flatMap((text) =>
      decodeSaved(text).pipe(
        Effect.match({ onFailure: () => false, onSuccess: ({ id }) => id === savedId }),
      ),
    ),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );

  const grantFullAccess = Effect.fn("NativeInputAccess.grantFullAccess")(
    function* (
      expected: number,
      host: ExecutionHost,
      retire: Effect.Effect<void>,
      basis: Extract<LevelChange, { level: "full" }> | { readonly selection: string },
    ) {
      const raise = "selection" in basis ? undefined : basis;
      if (expected !== revision) return yield* changed();
      if (disabled)
        return yield* failure("A Computer Use plugin is disabled. Enable it and restart first.");
      if (pending) return yield* failure("Save the pending Computer Use restriction first.");
      if (raise) {
        if (!grant) return yield* failure("Computer Use access is off.");
        if (
          host.environmentId !== raise.environmentId ||
          host.id !== raise.executionHost ||
          grant.id !== raise.grantId
        )
          return yield* changed();
        if (grant.level === "full") return grant;
      } else if (grant) {
        // Enabling again keeps a restriction the user chose.
        return grant;
      }
      const next = yield* issue(
        "full",
        grant?.grantedAt ?? DateTime.formatIso(yield* DateTime.now),
      );
      if (expected !== revision) return yield* changed();
      savingFull = true;
      const unchanged =
        "selection" in basis
          ? selectionVersion.pipe(Effect.map((version) => version === basis.selection))
          : holdsSaved;
      const written = yield* withSelectionLock(
        expected,
        Effect.gen(function* () {
          if (expected !== revision || !(yield* unchanged)) return false;
          yield* save(next, host);
          return true;
        }),
      ).pipe(
        Effect.mapError(() =>
          expected === revision ? failure("Could not save Computer Use access.") : changed(),
        ),
      );
      if (expected !== revision) return yield* changed();
      if (!written) {
        grant = undefined;
        yield* retire;
        return yield* changed();
      }
      yield* retire;
      if (expected !== revision) return yield* changed();
      grant = next;
      return next;
    },
    Effect.ensuring(
      Effect.sync(() => {
        savingFull = false;
      }),
    ),
    Effect.uninterruptible,
    serial.withPermit,
  );

  const enable = Effect.fn("NativeInputAccess.enable")(function* (
    confirmed: Pick<ExecutionHost, "environmentId" | "id">,
    retire: Effect.Effect<void>,
  ) {
    let expected = revision;
    const selection = yield* selectionVersion.pipe(
      Effect.mapError(() => failure("Could not read the installed plugins.")),
    );
    // Keeping a grant the command line removed would report access that the next start lacks.
    if (grant && (yield* isForgotten)) {
      if (expected !== revision) return yield* changed();
      expected++;
      yield* revoke(retire);
    }
    const host = yield* requireHost;
    if (confirmed.environmentId !== host.environmentId || confirmed.id !== host.id)
      return yield* failure("The execution Mac changed. Review it in Settings again.");
    return yield* grantFullAccess(expected, host, retire, { selection });
  });

  // The command line forgets access by removing the file. Saving a level must not restore it.
  const isForgotten = fs.exists(file).pipe(
    Effect.map((exists) => !exists),
    Effect.orElseSucceed(() => true),
  );
  const saveRestriction = Effect.fn("NativeInputAccess.saveRestriction")(function* (
    expected: number,
    next: { grant: NativeInputGrant; host: ExecutionHost } | undefined,
  ) {
    if (expected !== revision) return yield* changed();
    const marked = yield* fs
      .writeFileString(pendingFile, next ? "observe" : "revoke", { mode: 0o600 })
      .pipe(Effect.isSuccess);
    let forgotten = false;
    if (next) {
      const { grant: limited, host } = next;
      yield* withSelectionLock(
        expected,
        Effect.gen(function* () {
          if (expected !== revision) return;
          forgotten = !(yield* holdsSaved);
          if (forgotten) grant = undefined;
          else yield* save(limited, host);
          if (expected === revision) yield* fs.remove(pendingFile, { force: true });
        }),
      ).pipe(
        // With no marker and no new file, only emptying the old grant keeps it from loading again.
        Effect.tapError(() =>
          marked
            ? Effect.void
            : holdsSaved.pipe(
                Effect.orElseSucceed(() => true),
                Effect.flatMap((holds) => (holds ? fs.truncate(file) : Effect.void)),
                Effect.ignore,
              ),
        ),
        Effect.mapError(() =>
          expected === revision
            ? failure(
                "Computer Use is limited to observation now, but the change could not be saved.",
              )
            : changed(),
        ),
      );
    } else {
      if (!marked) yield* fs.truncate(file).pipe(Effect.ignore);
      yield* fs.remove(file, { force: true }).pipe(
        Effect.andThen(() =>
          expected === revision ? fs.remove(pendingFile, { force: true }) : Effect.void,
        ),
        Effect.mapError(() =>
          failure("Computer Use access is off now, but the change could not be saved."),
        ),
      );
    }
    if (expected !== revision) return yield* changed();
    pending = undefined;
    if (forgotten) return yield* failure("Computer Use access is off.");
  }, serial.withPermit);

  const restrict = Effect.fn("NativeInputAccess.restrict")(function* (
    next: { grant: NativeInputGrant; host: ExecutionHost; expected: number } | undefined,
    retire: Effect.Effect<void>,
  ) {
    if (next && next.expected !== revision) return yield* changed();
    const expected = ++revision;
    // Even with no grant loaded, the file may hold one this start could not recognise.
    grant = next?.grant;
    pending = next ? "observe" : "revoke";
    yield* retire;
    yield* saveRestriction(expected, next);
  }, Effect.uninterruptible);

  const revoke = Effect.fn("NativeInputAccess.revoke")(function* (retire: Effect.Effect<void>) {
    yield* restrict(undefined, retire);
  });
  const revokeIfForgotten = Effect.fn("NativeInputAccess.revokeIfForgotten")(function* (
    retire: Effect.Effect<void>,
  ) {
    if (grant && (yield* isForgotten)) yield* revoke(retire);
  });

  const setLevel = Effect.fn("NativeInputAccess.setLevel")(function* (
    input: LevelChange,
    retire: Effect.Effect<void>,
  ) {
    if (input.level === "full") yield* revokeIfForgotten(retire);
    const expected = revision;
    const host = yield* requireHost;
    if (input.level === "full") return yield* grantFullAccess(expected, host, retire, input);
    if (expected !== revision) return yield* changed();
    if (!grant) {
      // An observe-only request can supersede an enable, but cannot grant access from off.
      if (!pending) yield* restrict(undefined, retire);
      return yield* failure("Computer Use access is off.");
    }
    if (grant.level === "observe" && !pending && !savingFull) {
      revision++;
      return grant;
    }
    const next = yield* issue("observe", grant.grantedAt);
    yield* restrict({ grant: next, host, expected }, retire);
    return next;
  });

  return NativeInputAccess.of({
    current: () => (disabled ? undefined : grant),
    pendingRestriction: () => pending,
    companionDisabled: () => disabled,
    disableCompanion: Effect.fn("NativeInputAccess.disableCompanion")(function* (retire) {
      disabled = true;
      yield* revoke(retire);
    }, Effect.uninterruptible),
    executionHost,
    enable,
    setLevel,
    revoke,
    revokeIfForgotten,
  });
});

export const layer = Layer.effect(NativeInputAccess, make);

/** An unsaved grant for isolated hosts and tests. */
export const layerTest = (level: NativeInputAccessLevel | undefined) =>
  Layer.sync(NativeInputAccess, () => {
    let generation = 0;
    const issue = (next: NativeInputAccessLevel): NativeInputGrant => ({
      id: String(++generation),
      level: next,
      grantedAt: "2026-01-01T00:00:00.000Z",
    });
    let grant = level && issue(level);
    let disabled = false;
    const set = Effect.fn("NativeInputAccess.set")(function* (
      next: NativeInputAccessLevel,
      retire: Effect.Effect<void>,
    ) {
      if (grant?.level === next) return grant;
      grant = issue(next);
      yield* retire;
      return grant;
    });
    return NativeInputAccess.of({
      current: () => grant,
      pendingRestriction: () => undefined,
      companionDisabled: () => disabled,
      disableCompanion: Effect.fn("NativeInputAccess.disableCompanion")(function* (retire) {
        disabled = true;
        grant = undefined;
        yield* retire;
      }),
      executionHost: Effect.succeed(null),
      enable: Effect.fn("NativeInputAccess.enable")(function* (_confirmed, retire) {
        if (disabled)
          return yield* new NativeInputAccessError({
            message: "A Computer Use plugin is disabled.",
          });
        return yield* set(grant?.level ?? "full", retire);
      }),
      setLevel: Effect.fn("NativeInputAccess.setLevel")(function* (
        input: LevelChange,
        retire: Effect.Effect<void>,
      ) {
        return yield* set(input.level, retire);
      }),
      revokeIfForgotten: Effect.fn("NativeInputAccess.revokeIfForgotten")(() => Effect.void),
      revoke: Effect.fn("NativeInputAccess.revoke")(function* (retire) {
        if (!grant) return;
        grant = undefined;
        yield* retire;
      }),
    });
  });

/**
 * The Settings action. The grant is the Mac's, so a change ends every native input session of every
 * plugin, and no earlier frame can authorize input after revocation, even once access returns. The
 * plugin state and macOS permissions in the answer are those of `input.pluginId`.
 */
export const manage = Effect.fn("NativeInputAccess.manage")(function* (
  input: NativeInputAccessInput,
  services: {
    readonly access: NativeInputAccess["Service"];
    readonly previews: FeaturePreviews.FeaturePreviews["Service"];
    readonly installed: FeatureInstallation | undefined;
  },
) {
  const { access, previews } = services;
  const retire = previews.endNativeInput;
  if (input.action === "enable")
    yield* access.enable({ environmentId: input.environmentId, id: input.executionHost }, retire);
  else if (input.action === "set-level") yield* access.setLevel(input, retire);
  else if (input.action === "revoke") yield* access.revoke(retire);
  const os = yield* previews.readiness(input.pluginId).pipe(
    Effect.map((grants): NativeInputAccessStatus["os"] => {
      const permissions = grants.flatMap((entry) => (entry.granted ? [] : [entry.permission]));
      return permissions.length === 0 ? { state: "ready" } : { state: "missing", permissions };
    }),
    Effect.catch((error) =>
      Effect.succeed({
        state: "unknown" as const,
        reason: error.reason ?? "companion-unavailable",
      }),
    ),
  );
  const executionHost = yield* access.executionHost;
  const pendingRestriction = access.pendingRestriction();
  return {
    executionHost,
    companion: access.companionDisabled()
      ? "disabled"
      : (nativeInputSelection(services.installed, input.pluginId) ?? "absent"),
    ...(pendingRestriction && { pendingRestriction }),
    access: access.current() ?? null,
    os,
  } satisfies NativeInputAccessStatus;
});

interface Declarations {
  readonly installed: FeatureInstallation | undefined;
  readonly installer: Pick<FeaturePluginInstaller.FeaturePluginInstaller["Service"], "status">;
}

/**
 * Whether a plugin declares native input, in the running installation or the saved selection. A
 * selection that cannot be read counts as declaring it, so the change still turns access off.
 */
export const declaresNativeInput = Effect.fn("NativeInputAccess.declaresNativeInput")(function* (
  pluginId: string,
  { installed, installer }: Declarations,
) {
  const declares = (
    plugins: ReadonlyArray<{ readonly release: Parameters<typeof nativeInputOf>[0] }>,
  ) =>
    plugins.some(
      ({ release }) => release.pluginId === pluginId && nativeInputOf(release) !== undefined,
    );
  if (declares(installed?.selection.plugins ?? [])) return true;
  return yield* installer.status("active", { checkCompanions: false }).pipe(
    Effect.map((saved) => declares(saved?.plugins ?? [])),
    Effect.orElseSucceed(() => true),
  );
});

/** The same rule as `manageCompanions`, for changes that come through the plugin catalog. */
export const beforePluginChange =
  (
    services: Declarations & {
      readonly access: NativeInputAccess["Service"];
      readonly previews: Pick<FeaturePreviews.FeaturePreviews["Service"], "endNativeInput">;
    },
  ): BeforeChange =>
  (change, apply) => {
    const revoke = services.access
      .disableCompanion(services.previews.endNativeInput)
      .pipe(Effect.mapError(({ message }) => new ProviderInstallationError({ problem: message })));
    if (change.action === "rollback") return apply(revoke).pipe(Effect.uninterruptible);
    if (change.action !== "disable" && change.action !== "uninstall") return apply();
    return declaresNativeInput(change.pluginId, services).pipe(
      Effect.flatMap((declares) =>
        declares ? apply(revoke).pipe(Effect.uninterruptible) : apply(),
      ),
    );
  };

/** Selection changes take effect on restart, but the old native runtime must stop now. */
export const manageCompanions = Effect.fn("NativeInputAccess.manageCompanions")(function* (
  input: FeaturePluginInstaller.FeatureSelectionInput,
  services: Omit<Declarations, "installer"> & {
    readonly installer: Pick<
      FeaturePluginInstaller.FeaturePluginInstaller["Service"],
      "manageCompanions" | "overridden" | "status"
    >;
    readonly access: NativeInputAccess["Service"];
    readonly previews: Pick<FeaturePreviews.FeaturePreviews["Service"], "endNativeInput">;
  },
) {
  const { installer, access, previews } = services;
  if (
    (input.action === "disable" || input.action === "uninstall") &&
    (yield* declaresNativeInput(input.pluginId, services))
  ) {
    // The installer refuses this change, so the saved access must stay too.
    if (installer.overridden) return yield* installer.manageCompanions(input);
    return yield* access.disableCompanion(previews.endNativeInput).pipe(
      Effect.andThen(() => installer.manageCompanions(input)),
      Effect.uninterruptible,
    );
  }
  if (input.action !== "rollback") return yield* installer.manageCompanions(input);
  const revoke = access
    .disableCompanion(previews.endNativeInput)
    .pipe(Effect.mapError(({ message }) => new ProviderInstallationError({ problem: message })));
  return yield* installer.manageCompanions(input, revoke).pipe(Effect.uninterruptible);
});
