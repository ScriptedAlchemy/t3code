import {
  EnvironmentId,
  IsoDateTime,
  PeekabooAccessError,
  PeekabooAccessLevel,
  PeekabooExecutionHostId,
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
import type * as FeaturePreviews from "./FeaturePreviews.ts";
import { PEEKABOO_PLUGIN_ID, peekabooSelection } from "./Peekaboo.ts";

const PEEKABOO_ACCESS_FILE = "peekaboo-access.json";

/** One user's consent on one execution Mac. Every change issues a new id. */
export interface PeekabooGrant {
  readonly id: string;
  readonly level: PeekabooAccessLevel;
  readonly grantedAt: string;
}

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
    readonly setLevel: (
      level: PeekabooAccessLevel,
    ) => Effect.Effect<PeekabooGrant, PeekabooAccessError>;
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
    // Enabling again keeps a restriction the user chose.
    if (grant !== undefined) return grant;
    const next = yield* issue("full", DateTime.formatIso(yield* DateTime.now));
    yield* save(next, host).pipe(Effect.mapError(() => failure("Could not save Peekaboo access.")));
    grant = next;
    return next;
  }, serial.withPermits(1));
  const setLevel = Effect.fn("PeekabooAccess.setLevel")(function* (level: PeekabooAccessLevel) {
    const host = yield* requireHost;
    const previous = grant;
    if (previous === undefined) return yield* failure("Peekaboo access is off.");
    if (previous.level === level) return previous;
    const next = yield* issue(level, previous.grantedAt);
    // A restriction applies before it is saved. Widening waits for the saved record.
    if (level === "observe") grant = next;
    yield* save(next, host).pipe(
      Effect.mapError(() =>
        failure(
          level === "observe"
            ? "Peekaboo is limited to observation now, but the change could not be saved."
            : "Could not save Peekaboo access.",
        ),
      ),
    );
    grant = next;
    return next;
  }, serial.withPermits(1));
  const revoke = Effect.gen(function* () {
    if (grant === undefined) return;
    // Deny before saving, so a slow or failed write cannot delay revocation.
    grant = undefined;
    yield* fs
      .remove(file, { force: true })
      .pipe(
        Effect.mapError(() =>
          failure("Peekaboo access is off now, but the change could not be saved."),
        ),
      );
  }).pipe(serial.withPermits(1));

  return PeekabooAccess.of({ current: () => grant, executionHost, enable, setLevel, revoke });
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
    const set = (next: PeekabooAccessLevel) =>
      Effect.sync(() => (grant?.level === next ? grant : (grant = issue(next))));
    return PeekabooAccess.of({
      current: () => grant,
      executionHost: Effect.succeed(null),
      enable: Effect.fn("PeekabooAccess.enable")(function* () {
        return yield* set(grant?.level ?? "full");
      }),
      setLevel: Effect.fn("PeekabooAccess.setLevel")(function* (next: PeekabooAccessLevel) {
        return yield* set(next);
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
        ? access.setLevel(input.level)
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
  const grant = access.current();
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
  return {
    executionHost: yield* access.executionHost,
    companion: peekabooSelection(services.installed) ?? "absent",
    access: grant === undefined ? null : { level: grant.level, grantedAt: grant.grantedAt },
    os,
  } satisfies PeekabooAccessStatus;
});
