import {
  EnvironmentId,
  IsoDateTime,
  PeekabooAccessError,
  PeekabooAccessLevel,
  PeekabooExecutionHostId,
  type FeatureCompanionManagementInput,
  type FeatureCompanionManagementResult,
  type PeekabooAccessInput,
  type PeekabooAccessStatus,
} from "@t3tools/contracts";
import type { FeatureInstallation } from "@t3tools/plugin-api/installation";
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
import { PEEKABOO_PLUGIN_ID, peekabooSelection } from "./Peekaboo.ts";

const PEEKABOO_ACCESS_FILE = "peekaboo-access.json";

/** One user's consent on one execution Mac. Every change issues a new id. */
export interface PeekabooGrant {
  readonly id: string;
  readonly level: PeekabooAccessLevel;
  readonly grantedAt: string;
}

type LevelChange = Extract<PeekabooAccessInput, { action: "set-level" }>;
type ExecutionHost = NonNullable<PeekabooAccessStatus["executionHost"]>;

const SavedGrant = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    environmentId: EnvironmentId,
    executionHost: PeekabooExecutionHostId,
    id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64)),
    level: PeekabooAccessLevel,
    grantedAt: IsoDateTime,
  }),
);
const decodeSaved = Schema.decodeUnknownEffect(SavedGrant);
const encodeSaved = Schema.encodeEffect(SavedGrant);

export class PeekabooAccess extends Context.Service<
  PeekabooAccess,
  {
    /** The saved grant, read at each use. Undefined denies every Peekaboo operation but Stop. */
    readonly current: () => PeekabooGrant | undefined;
    /** Null where no Mac and OS user can hold a grant. */
    readonly executionHost: Effect.Effect<ExecutionHost | null>;
    readonly enable: (
      confirmed: Pick<ExecutionHost, "environmentId" | "id">,
    ) => Effect.Effect<PeekabooGrant, PeekabooAccessError>;
    readonly pendingRestriction: () => PeekabooAccessStatus["pendingRestriction"];
    readonly companionDisabled: () => boolean;
    readonly disableCompanion: Effect.Effect<void, PeekabooAccessError>;
    readonly setLevel: (input: LevelChange) => Effect.Effect<PeekabooGrant, PeekabooAccessError>;
    readonly revoke: Effect.Effect<void, PeekabooAccessError>;
  }
>()("t3/plugins/PeekabooAccess") {}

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
  const file = path.join(stateDir, PEEKABOO_ACCESS_FILE);
  const pendingFile = file + ".pending";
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
          ["t3-peekaboo-access", environmentId, String(userId), uuid.toUpperCase()].join("\0"),
        ),
      );
      return { environmentId, id, name: hostname } satisfies ExecutionHost;
    }),
  );

  const failure = (message: string) => new PeekabooAccessError({ message });
  const save = Effect.fn("PeekabooAccess.save")(
    function* (next: PeekabooGrant, host: ExecutionHost) {
      const text = yield* encodeSaved({
        version: 1,
        environmentId,
        executionHost: host.id,
        ...next,
      });
      const temp = yield* fs.makeTempFileScoped({
        directory: stateDir,
        prefix: ".peekaboo-access-",
      });
      yield* fs.writeFileString(temp, text);
      yield* fs.rename(temp, file);
    },
    Effect.scoped,
    Effect.tapError((error) => Effect.logWarning("Cannot save Peekaboo access", { error })),
  );

  let grant: PeekabooGrant | undefined;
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
    if (host !== null && savedEnvironment === environmentId && savedHost === host.id) grant = rest;
    else yield* Effect.logInfo("Ignoring Peekaboo access saved for another Mac or user.");
  }

  if (pending === "observe" && grant) grant = { ...grant, level: "observe" };
  else if (pending) {
    pending = "revoke";
    grant = undefined;
  }

  const requireHost = Effect.gen(function* () {
    const host = yield* executionHost;
    if (host === null)
      return yield* failure("Peekaboo access needs a macOS execution host with a signed-in user.");
    return host;
  });
  const issue = (level: PeekabooAccessLevel, grantedAt: string) =>
    random.uuidV4().pipe(Effect.map((id): PeekabooGrant => ({ id, level, grantedAt })));

  const enable = Effect.fn("PeekabooAccess.enable")(function* (
    confirmed: Pick<ExecutionHost, "environmentId" | "id">,
  ) {
    const host = yield* requireHost;
    if (confirmed.environmentId !== host.environmentId || confirmed.id !== host.id)
      return yield* failure("The execution Mac changed. Review it in Settings again.");
    if (disabled)
      return yield* failure("The Peekaboo companion is disabled. Enable it and restart first.");
    if (pending) return yield* failure("Save the pending Peekaboo restriction first.");
    // Enabling again keeps a restriction the user chose.
    if (grant !== undefined) return grant;
    const next = yield* issue("full", DateTime.formatIso(yield* DateTime.now));
    yield* save(next, host).pipe(Effect.mapError(() => failure("Could not save Peekaboo access.")));
    grant = next;
    return next;
  }, serial.withPermits(1));
  const restrict = Effect.fn("PeekabooAccess.restrict")(function* (
    next: { grant: PeekabooGrant; host: ExecutionHost } | undefined,
  ) {
    grant = next?.grant;
    pending = next ? "observe" : "revoke";
    // If the directory cannot accept a new file, still try to remove or replace the old grant.
    yield* fs
      .writeFileString(pendingFile, pending, { mode: 0o600 })
      .pipe(Effect.catch(() => fs.truncate(file).pipe(Effect.ignore)));
    const persist = next ? save(next.grant, next.host) : fs.remove(file, { force: true });
    yield* persist.pipe(
      Effect.andThen(fs.remove(pendingFile, { force: true })),
      Effect.mapError(() =>
        failure(
          next
            ? "Peekaboo is limited to observation now, but the change could not be saved."
            : "Peekaboo access is off now, but the change could not be saved.",
        ),
      ),
    );
    pending = undefined;
  }, Effect.uninterruptible);

  const setLevel = Effect.fn("PeekabooAccess.setLevel")(function* (input: LevelChange) {
    const host = yield* requireHost;
    const previous = grant;
    if (previous === undefined) return yield* failure("Peekaboo access is off.");
    if (input.level === "full") {
      if (
        host.environmentId !== input.environmentId ||
        host.id !== input.executionHost ||
        previous.id !== input.grantId ||
        pending
      )
        return yield* failure("The execution Mac or access changed. Review it in Settings again.");
      if (previous.level === "full") return previous;
      const next = yield* issue("full", previous.grantedAt);
      yield* save(next, host).pipe(
        Effect.mapError(() => failure("Could not save Peekaboo access.")),
      );
      grant = next;
      return next;
    }
    if (previous.level === "observe" && !pending) return previous;
    const next = yield* issue("observe", previous.grantedAt);
    yield* restrict({ grant: next, host });
    return next;
  }, serial.withPermits(1));
  const revoke = Effect.gen(function* () {
    if (grant || pending) yield* restrict(undefined);
  }).pipe(serial.withPermits(1));

  return PeekabooAccess.of({
    current: () => (disabled ? undefined : grant),
    pendingRestriction: () => pending,
    companionDisabled: () => disabled,
    disableCompanion: Effect.gen(function* () {
      disabled = true;
      yield* revoke;
    }),
    executionHost,
    enable,
    setLevel,
    revoke,
  });
});

export const layer = Layer.effect(PeekabooAccess, make);

/** An unsaved grant for isolated hosts and tests. */
export const layerTest = (level: PeekabooAccessLevel | undefined) =>
  Layer.sync(PeekabooAccess, () => {
    let generation = 0;
    const issue = (next: PeekabooAccessLevel): PeekabooGrant => ({
      id: String(++generation),
      level: next,
      grantedAt: "2026-01-01T00:00:00.000Z",
    });
    let grant = level && issue(level);
    let disabled = false;
    const set = (next: PeekabooAccessLevel) =>
      Effect.sync(() => (grant?.level === next ? grant : (grant = issue(next))));
    return PeekabooAccess.of({
      current: () => grant,
      pendingRestriction: () => undefined,
      companionDisabled: () => disabled,
      disableCompanion: Effect.sync(() => {
        disabled = true;
        grant = undefined;
      }),
      executionHost: Effect.succeed(null),
      enable: Effect.fn("PeekabooAccess.enable")(function* () {
        if (disabled)
          return yield* new PeekabooAccessError({ message: "The Peekaboo companion is disabled." });
        return yield* set(grant?.level ?? "full");
      }),
      setLevel: Effect.fn("PeekabooAccess.setLevel")(function* (input: LevelChange) {
        return yield* set(input.level);
      }),
      revoke: Effect.sync(() => {
        grant = undefined;
      }),
    });
  });

/**
 * The Settings action. A change ends every Peekaboo session, so no earlier frame can authorize
 * input after revocation, even once access returns.
 */
export const manage = Effect.fn("PeekabooAccess.manage")(function* (
  input: PeekabooAccessInput,
  services: {
    readonly access: PeekabooAccess["Service"];
    readonly previews: FeaturePreviews.FeaturePreviews["Service"];
    readonly installed: FeatureInstallation | undefined;
  },
) {
  const { access, previews } = services;
  const before = access.current()?.id;
  const change =
    input.action === "enable"
      ? access.enable({ environmentId: input.environmentId, id: input.executionHost })
      : input.action === "set-level"
        ? access.setLevel(input)
        : input.action === "revoke"
          ? access.revoke
          : Effect.void;
  // A failed save can still leave access narrower in memory, so end sessions either way.
  yield* change.pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        access.current()?.id === before ? Effect.void : previews.endPlugin(PEEKABOO_PLUGIN_ID),
      ),
    ),
  );
  const os = yield* previews.readiness(PEEKABOO_PLUGIN_ID).pipe(
    Effect.map((grants): PeekabooAccessStatus["os"] => {
      const permissions = grants.flatMap((entry) => (entry.granted ? [] : [entry.permission]));
      return permissions.length === 0 ? { state: "ready" } : { state: "missing", permissions };
    }),
    Effect.catch((error) =>
      Effect.succeed({
        state: "unknown" as const,
        reason: error.reason ?? "peekaboo-not-installed",
      }),
    ),
  );
  const executionHost = yield* access.executionHost;
  const pendingRestriction = access.pendingRestriction();
  return {
    executionHost,
    companion: access.companionDisabled()
      ? "disabled"
      : (peekabooSelection(services.installed) ?? "absent"),
    ...(pendingRestriction && { pendingRestriction }),
    access: access.current() ?? null,
    os,
  } satisfies PeekabooAccessStatus;
});

const peekabooEnabled = (result: FeatureCompanionManagementResult) =>
  result.companions.some(
    ({ pluginId, enabled, unavailable }) =>
      pluginId === PEEKABOO_PLUGIN_ID && enabled && !unavailable,
  );

/** Selection changes take effect on restart, but the old native runtime must stop now. */
export const manageCompanions = Effect.fn("PeekabooAccess.manageCompanions")(function* (
  input: FeatureCompanionManagementInput,
  services: {
    readonly installer: Pick<
      FeaturePluginInstaller.FeaturePluginInstaller["Service"],
      "manageCompanions"
    >;
    readonly access: PeekabooAccess["Service"];
    readonly previews: Pick<FeaturePreviews.FeaturePreviews["Service"], "endPlugin">;
  },
) {
  const { installer, access, previews } = services;
  const disabling = input.action === "disable" && input.pluginId === PEEKABOO_PLUGIN_ID;
  const rollingBack =
    input.action === "rollback" &&
    peekabooEnabled(yield* installer.manageCompanions({ action: "status" }));
  if (!disabling && !rollingBack) return yield* installer.manageCompanions(input);
  return yield* installer.manageCompanions(input).pipe(
    Effect.tap((result) =>
      disabling || !peekabooEnabled(result)
        ? access.disableCompanion.pipe(Effect.ensuring(previews.endPlugin(PEEKABOO_PLUGIN_ID)))
        : Effect.void,
    ),
    Effect.uninterruptible,
  );
});
