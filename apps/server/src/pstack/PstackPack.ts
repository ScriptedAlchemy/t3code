import {
  AuthOrchestrationReadScope,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  resolveProjectProviderInstanceEnabled,
  type ComposerContextRecord,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { parseSkillFrontmatter } from "@t3tools/shared/skillFrontmatter";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64 from "effect/encoding/Base64";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { readOrchestrationProviders } from "../provider/orchestrationTargets.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { planPstackComposer, referencesPstack } from "./composer.ts";
import { findPlugin, PstackFeatureHost, type PstackFeatureBinding } from "./PstackFeatureHost.ts";
import {
  PSTACK_LAYOUT_VERSION,
  PSTACK_PLUGIN_ID,
  PSTACK_PROVIDER_OPERATION,
  PSTACK_SKILL_PREFIX,
  PstackProviderResponse,
  pstackHash,
} from "./providerContract.ts";
import {
  formatPstackBlock,
  formatPstackLocator,
  migrateModelProviderInstances,
  parseModelsFile,
  resolveRoles,
} from "./pstackModels.ts";
import { parsePstackRoleDefinitions } from "./roles.ts";

class PstackPackError extends Schema.TaggedError<PstackPackError>()("PstackPackError", {
  path: Schema.String,
  operation: Schema.Literals(["materialize", "catalog", "expand"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Unable to ${this.operation} the pstack pack.`;
  }
}

const isPstackPackError = Schema.is(PstackPackError);

/** The plugin is not running, so a harness's own pstack install is still in charge. */
const ABSENT_REASONS = ["not-installed", "disabled", "starting", "not-started"] as const;

class PstackProviderError extends Schema.TaggedError<PstackProviderError>()("PstackProviderError", {
  reason: Schema.Literals([
    ...ABSENT_REASONS,
    "incompatible",
    "no-project",
    "timed-out",
    "failed",
    "invalid-result",
  ]),
}) {
  override get message() {
    switch (this.reason) {
      case "not-installed":
        return "The pstack plugin is not installed. Install pstack in Settings → Plugins, then restart T3 Code.";
      case "disabled":
        return "The pstack plugin is off. Enable pstack in Settings → Plugins, then restart T3 Code. If it is already enabled, update it there.";
      case "starting":
        return "The pstack plugin is still starting. Try again in a moment.";
      case "not-started":
        return "The pstack plugin did not start. Open pstack in Settings → Plugins, or restart T3 Code.";
      case "incompatible":
        return "The installed pstack plugin does not work with this version of T3 Code. Update pstack in Settings → Plugins, then restart T3 Code.";
      case "no-project":
        return "The pstack plugin needs a project before it can supply skills.";
      case "timed-out":
        return "The pstack plugin did not supply its skills in time. Try again.";
      case "failed":
        return "The pstack plugin failed to supply its skills. Open pstack in Settings → Plugins, or restart T3 Code.";
      case "invalid-result":
        return "The pstack plugin supplied an invalid pack. Update pstack in Settings → Plugins, then restart T3 Code.";
    }
  }
}

const isPstackProviderError = Schema.is(PstackProviderError);
const isAbsent = (error: unknown) =>
  isPstackProviderError(error) && ABSENT_REASONS.some((reason) => reason === error.reason);

const decodeProviderResponse = Schema.decodeUnknownEffect(PstackProviderResponse);
// The pack is about 4 MB; anything far larger is not a pstack pack.
const MAX_PROVIDER_PACK_BYTES = 64 * 1024 * 1024;
const MIN_PROVIDER_CHUNK_BYTES = 16 * 1024;
const isProviderPackPath = (packPath: string) =>
  !packPath.startsWith(".t3-") &&
  !/[\\:\0]/.test(packPath) &&
  packPath.split("/").every((part) => part !== "" && part !== "." && part !== "..");

const providerPrincipal: FeatureRuntime.FeaturePrincipal = {
  sessionId: "t3:pstack",
  scopes: [AuthOrchestrationReadScope],
};

export const bindFeatureRuntime = Effect.fn("PstackPack.bindFeatureRuntime")(function* (
  runtime: PstackFeatureBinding["runtime"],
) {
  const host = yield* PstackFeatureHost;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const anyProject = projects.list().pipe(
    Effect.map(
      (rows) => rows.find((row) => row.archivedAt === null && row.deletedAt === null)?.projectId,
    ),
    Effect.orElseSucceed(() => undefined),
  );
  yield* host.bind({
    runtime,
    environmentId,
    anyProject,
    firstProject: Stream.unwrap(
      Effect.gen(function* () {
        // Read first, so a project created between the two reads is still seen.
        const afterSequence = yield* events.latestApplicationSequence;
        if ((yield* anyProject) !== undefined) return Stream.empty;
        return events.streamProjectedApplicationEvents({
          afterSequence,
          filter: (event) => "type" in event && event.type === "project.created",
          project: ({ sequence }) => ({ sequence }),
        });
      }),
    ).pipe(
      Stream.take(1),
      Stream.catchCause(() => Stream.empty),
    ),
  });
});

export class PstackPack extends Context.Service<
  PstackPack,
  {
    readonly catalog: Effect.Effect<ReadonlyArray<ServerProviderSkill> | undefined>;
    /** The catalog again whenever the plugin's state may have changed it. */
    readonly catalogUpdates: Stream.Stream<ReadonlyArray<ServerProviderSkill> | undefined>;
    readonly expandComposer: (
      input: {
        readonly projectId: ProjectId;
        readonly parentModelSelection?: ModelSelection;
        readonly supportsOrchestrationTools?: boolean;
        readonly text: string;
        readonly records: ReadonlyArray<ComposerContextRecord>;
      },
      message: Pick<
        OrchestrationV2ConversationMessage,
        "createdBy" | "notification" | "delegatedCompletion"
      >,
    ) => Effect.Effect<{
      readonly text: string;
      readonly records: ReadonlyArray<ComposerContextRecord>;
    }>;
  }
>()("t3/pstack/PstackPack") {}

const make = Effect.fn("PstackPack.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const featureHost = yield* PstackFeatureHost;
  const directory = path.join(config.stateDir, "pstack");
  // Older servers cannot read this layout's roles; keep their working pack intact.
  const packDir = path.join(directory, `pack-v${PSTACK_LAYOUT_VERSION}`);
  const modelsPath = path.join(directory, "models.md");
  // Seats saved before proxy mode can name instances that no longer exist.
  yield* fs.readFileString(modelsPath).pipe(
    Effect.flatMap((saved) => {
      const file = migrateModelProviderInstances(saved, ServerSettings.retiredInstanceSuccessor);
      return file === saved ? Effect.void : fs.writeFileString(modelsPath, file);
    }),
    Effect.catch((cause) =>
      cause.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("could not move pstack role seats off retired providers", cause),
    ),
  );
  const stampPath = path.join(packDir, ".t3-pstack-hash");
  // Names the plugin release that wrote the pack, so a restart reuses it without a call. Packs from
  // T3 versions that had pstack built in lack it, and are replaced.
  const providerPath = path.join(packDir, ".t3-pstack-provider");
  const readStamp = fs.readFileString(stampPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.void,
    ),
  );
  const readProviderMarker = fs.readFileString(providerPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.void,
    ),
  );
  const matchesStamp = Effect.fn("PstackPack.matchesStamp")(function* (
    hash: string,
    marker: string,
  ) {
    return (yield* readStamp) === hash && (yield* readProviderMarker) === marker;
  });
  const remove = Effect.fn("PstackPack.remove")(function* (target: string) {
    yield* fs
      .remove(target, { recursive: true, force: true })
      .pipe(Effect.catchCause((cause) => Effect.logWarning("Could not clean pstack files", cause)));
  });
  const prune = Effect.fn("PstackPack.prune")(
    function* () {
      const entries = yield* fs.readDirectory(directory);
      for (const entry of entries) {
        const owner = /^\.pack-(?:tmp|trash)-(\d+)-/.exec(entry);
        if (owner && !isProcessAlive(Number(owner[1]))) yield* remove(path.join(directory, entry));
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("Could not prune pstack files", cause)),
  );
  const readMetadata = Effect.fn("PstackPack.readMetadata")(
    function* (from: string) {
      const skills: ServerProviderSkill[] = [];
      const skillsDir = path.join(from, "skills");
      for (const folder of (yield* fs.readDirectory(skillsDir)).sort()) {
        const skillPath = path.join(skillsDir, folder, "SKILL.md");
        if (!(yield* fs.exists(skillPath))) continue;
        const frontmatter = parseSkillFrontmatter(yield* fs.readFileString(skillPath));
        skills.push({
          name: `${PSTACK_SKILL_PREFIX}${folder}`,
          path: path.join(packDir, "skills", folder, "SKILL.md"),
          scope: "t3",
          enabled: true,
          ...(frontmatter.kind === "parsed" && frontmatter.description
            ? { description: frontmatter.description }
            : {}),
          ...(frontmatter.kind === "parsed" && frontmatter.userInvocationOnly
            ? { userInvocationOnly: true }
            : {}),
        });
      }
      const roles = yield* fs.readFileString(path.join(from, "roles.json"));
      const defaults = yield* Effect.try({
        try: () => parsePstackRoleDefinitions(roles),
        catch: (cause) => new PstackPackError({ path: from, operation: "catalog", cause }),
      });
      return { skills, defaults };
    },
    Effect.mapError((cause) =>
      isPstackPackError(cause)
        ? cause
        : new PstackPackError({ path: packDir, operation: "catalog", cause }),
    ),
  );
  let cached:
    | { hash: string; metadata: Effect.Success<ReturnType<typeof readMetadata>> }
    | undefined;
  const materializeLock = yield* Semaphore.make(1);
  const readStampedMetadata = Effect.fn("PstackPack.readStampedMetadata")(function* (
    hash: string,
    marker: string,
  ) {
    const metadata = cached?.hash === hash ? cached.metadata : yield* readMetadata(packDir);
    if (!(yield* matchesStamp(hash, marker)))
      return yield* new PstackPackError({
        path: packDir,
        operation: "materialize",
        cause: "Pack changed while reading",
      });
    cached = { hash, metadata };
    return metadata;
  });
  /** Fills a private directory, then swaps it in for the published pack. */
  const publish = <E>(fill: (temporary: string) => Effect.Effect<string, E>, marker: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const temporary = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ directory, prefix: `.pack-tmp-${process.pid}-` }),
          remove,
        );
        const trash = temporary.replace(/\.pack-tmp-([^/\\]+)$/, ".pack-trash-$1");
        const hash = yield* fill(temporary);
        const metadata = yield* readMetadata(temporary);
        yield* fs.writeFileString(path.join(temporary, ".t3-pstack-hash"), hash);
        yield* fs.writeFileString(path.join(temporary, ".t3-pstack-provider"), marker);
        if (yield* matchesStamp(hash, marker)) return { hash, metadata };
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* fs.rename(packDir, trash).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.void,
              ),
            );
            yield* fs.rename(temporary, packDir).pipe(
              Effect.catch((error) =>
                matchesStamp(hash, marker).pipe(
                  Effect.flatMap((matches) => (matches ? Effect.void : Effect.fail(error))),
                ),
              ),
              Effect.onError(() => fs.rename(trash, packDir).pipe(Effect.ignoreCause)),
              Effect.ensuring(
                readStamp.pipe(
                  Effect.flatMap((stamp) => (stamp === undefined ? Effect.void : remove(trash))),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Could not clean replaced pstack pack", cause),
                  ),
                ),
              ),
            );
          }),
        );
        if (!(yield* matchesStamp(hash, marker)))
          return yield* new PstackPackError({
            path: packDir,
            operation: "materialize",
            cause: "Pack changed during publication",
          });
        return { hash, metadata };
      }),
    );
  const readPack = Effect.fn("PstackPack.readPack")(
    function* (projectId: ProjectId | undefined) {
      const failed = (reason: PstackProviderError["reason"]) => new PstackProviderError({ reason });
      const binding = featureHost.current();
      if (binding === undefined) return yield* failed("starting");
      const plugin = findPlugin(binding);
      if (plugin === undefined) return yield* failed("not-installed");
      const { releaseId, generation, startup } = plugin;
      if (!plugin.available || generation === undefined) {
        if (startup === undefined) return yield* failed("disabled");
        return yield* failed(
          startup.status === "starting" || startup.status === "waiting"
            ? "starting"
            : "not-started",
        );
      }
      if (
        !plugin.operations.some(
          (operation) =>
            operation.localId === PSTACK_PROVIDER_OPERATION.localId &&
            operation.version === PSTACK_PROVIDER_OPERATION.version &&
            operation.scope === "project",
        )
      )
        return yield* failed("incompatible");
      // Plugin IDs contain no spaces.
      const marker = `${PSTACK_PLUGIN_ID} ${releaseId}`;
      yield* fs.makeDirectory(directory, { recursive: true });
      const stamp = yield* readStamp;
      if (stamp !== undefined && (yield* readProviderMarker) === marker)
        return yield* readStampedMetadata(stamp, marker);
      const project = projectId ?? (yield* binding.anyProject);
      if (project === undefined) return yield* failed("no-project");
      const { hash, metadata } = yield* publish(
        Effect.fn("PstackPack.fillFromProvider")(
          function* (temporary) {
            const read = (offset: number | null) =>
              binding.runtime
                .invoke(
                  {
                    pluginId: PSTACK_PLUGIN_ID,
                    releaseId,
                    generation,
                    operationId: PSTACK_PROVIDER_OPERATION.localId,
                    operationVersion: PSTACK_PROVIDER_OPERATION.version,
                    requestId: SecureRandom.uuidV4Unsafe(),
                    scope: {
                      type: "project",
                      environmentId: binding.environmentId,
                      projectId: project,
                    },
                    input: { offset },
                    deadlineMs: PLUGIN_OPERATION_MAX_DEADLINE_MS,
                  },
                  providerPrincipal,
                )
                .pipe(
                  Effect.tapError((error) =>
                    Effect.logWarning("pstack plugin call failed", { code: error.code }),
                  ),
                  Effect.mapError((error) =>
                    failed(error.code === "deadline" ? "timed-out" : "failed"),
                  ),
                  Effect.flatMap((result) =>
                    decodeProviderResponse(result.value).pipe(
                      Effect.mapError(() => failed("invalid-result")),
                    ),
                  ),
                );
            const index = yield* read(null);
            if (!("files" in index)) return yield* failed("invalid-result");
            const total = index.files.reduce((sum, file) => sum + file.size, 0);
            if (
              total > MAX_PROVIDER_PACK_BYTES ||
              new Set(index.files.map((file) => file.path)).size !== index.files.length ||
              !index.files.every((file) => isProviderPackPath(file.path))
            )
              return yield* failed("invalid-result");
            const bytes = new Uint8Array(total);
            for (let offset = 0; offset < total;) {
              const chunk = yield* read(offset);
              const decoded = "data" in chunk ? Base64.decode(chunk.data) : undefined;
              if (
                decoded === undefined ||
                Result.isFailure(decoded) ||
                decoded.success.length === 0 ||
                offset + decoded.success.length > total ||
                (decoded.success.length < MIN_PROVIDER_CHUNK_BYTES &&
                  offset + decoded.success.length < total)
              )
                return yield* failed("invalid-result");
              bytes.set(decoded.success, offset);
              offset += decoded.success.length;
            }
            let offset = 0;
            const entries = index.files.map((file) => {
              const entry = {
                packPath: file.path,
                executable: file.executable,
                bytes: bytes.subarray(offset, offset + file.size),
              };
              offset += file.size;
              return entry;
            });
            if (pstackHash(entries) !== index.hash) return yield* failed("invalid-result");
            for (const entry of entries) {
              const destination = path.join(temporary, entry.packPath);
              yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
              yield* fs.writeFile(destination, entry.bytes);
              yield* fs.chmod(destination, entry.executable ? 0o755 : 0o644);
            }
            return index.hash;
          },
          Effect.timeoutOrElse({
            duration: PLUGIN_OPERATION_MAX_DEADLINE_MS,
            orElse: () => Effect.fail(failed("timed-out")),
          }),
        ),
        marker,
      );
      cached = { hash, metadata };
      return metadata;
    },
    Effect.mapError((cause) =>
      isPstackProviderError(cause) || isPstackPackError(cause)
        ? cause
        : new PstackPackError({ path: directory, operation: "materialize", cause }),
    ),
    materializeLock.withPermits(1),
    Effect.tap(() => prune()),
  );

  const getCatalog = Effect.fn("PstackPack.catalog")(
    function* () {
      if (!(yield* settings.getSettings).pstackEnabled) return undefined;
      return (yield* readPack(undefined)).skills;
    },
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);
      // Going without the plugin, or without a project yet, is an ordinary state.
      const ordinary =
        isAbsent(error) || (isPstackProviderError(error) && error.reason === "no-project");
      return (
        ordinary ? Effect.void : Effect.logWarning("pstack catalog is unavailable", cause)
      ).pipe(Effect.as(undefined));
    }),
  );
  const catalogUpdates = Stream.suspend(() => {
    const binding = featureHost.current();
    return binding === undefined
      ? Stream.empty
      : Stream.merge(binding.runtime.catalogChanges, binding.firstProject).pipe(
          Stream.mapEffect(() => getCatalog()),
        );
  });
  const hasNativeSkill = (
    selection: ModelSelection | undefined,
    skillNames: ReadonlyArray<string>,
  ) =>
    Effect.map(registry.getProviders, (providers) =>
      providers.some(
        (provider) =>
          provider.instanceId === selection?.instanceId &&
          provider.skills.some((skill) => skill.enabled && skillNames.includes(skill.name)),
      ),
    );

  const expandComposer: PstackPack["Service"]["expandComposer"] = Effect.fn(
    "PstackPack.expandComposer",
  )(
    function* (input, message) {
      const plan = planPstackComposer(input, message);
      if (plan === undefined && !referencesPstack(input, message)) return input;
      const currentSettings = yield* settings.getSettings;
      if (!currentSettings.pstackEnabled) return input;
      const pack = yield* readPack(input.projectId).pipe(
        Effect.catchIf(isAbsent, (error) =>
          // Without the plugin, a mention is ordinary text and the harness runs its own skills.
          Effect.flatMap(
            plan === undefined
              ? Effect.succeed(true)
              : hasNativeSkill(input.parentModelSelection, plan.skillNames),
            (leaveAlone) => (leaveAlone ? Effect.undefined : Effect.fail(error)),
          ),
        ),
      );
      if (pack === undefined) return input;
      if (plan === undefined)
        return { ...input, text: `${input.text.trimEnd()}\n\n${formatPstackLocator(packDir)}` };
      const names = new Set(
        plan.skillNames.filter((name) => pack.skills.some((skill) => skill.name === name)),
      );
      if (names.size === 0) return input;
      if (input.supportsOrchestrationTools === false)
        return plan.apply(
          names,
          "pstack is unavailable: this session does not expose T3 orchestration tools. Use a T3-managed session to run this workflow.",
        );
      const file = yield* fs.readFileString(modelsPath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.void,
        ),
        Effect.mapError(
          (cause) => new PstackPackError({ path: modelsPath, operation: "expand", cause }),
        ),
      );
      const providers = yield* readOrchestrationProviders().pipe(
        Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        Effect.provideService(ProviderAdapterRegistry.ProviderAdapterRegistryV2, adapters),
      );
      const expansion = formatPstackBlock({
        skillNames: [...names].map((name) => name.slice(PSTACK_SKILL_PREFIX.length)),
        packDir,
        modelsPath,
        resolved: resolveRoles({
          file: file === undefined ? undefined : parseModelsFile(file),
          defaults: pack.defaults,
          settings: currentSettings,
          ...(input.parentModelSelection === undefined
            ? {}
            : { parentModelSelection: input.parentModelSelection }),
          ...providers,
          providers: providers.providers.map((provider) => ({
            ...provider,
            enabled:
              provider.enabled &&
              resolveProjectProviderInstanceEnabled(
                currentSettings,
                input.projectId,
                provider.instanceId,
              ),
          })),
        }),
      });
      return plan.apply(names, expansion);
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          const reason =
            isPstackPackError(error) || isPstackProviderError(error)
              ? error.message
              : "Could not read pstack settings or providers.";
          return Effect.logWarning("pstack expansion is unavailable", cause).pipe(
            Effect.as({ ...input, text: `${input.text}\n\npstack is unavailable: ${reason}` }),
          );
        }),
      ),
  );
  return PstackPack.of({ catalog: getCatalog(), catalogUpdates, expandComposer });
});

export const layer = Layer.effect(PstackPack, make());
