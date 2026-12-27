import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import {
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { parseSkillFrontmatter } from "@t3tools/shared/skillFrontmatter";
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
import { resolveModelRoles } from "../provider/modelRoles.ts";
import { readOrchestrationProviders } from "../provider/orchestrationTargets.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import {
  formatSkillPackBlock,
  formatPstackLocator,
  mentionsPstack,
  planPluginSkills,
} from "./composer.ts";
import { makeLegacyModelsImport } from "./legacyModels.ts";
import {
  PstackFeatureHost,
  skillPackOperation,
  type PstackFeatureBinding,
} from "./PstackFeatureHost.ts";
import {
  PSTACK_LAYOUT_VERSION,
  PSTACK_PLUGIN_ID,
  PSTACK_SKILL_PREFIX,
  PstackProviderResponse,
  pstackHash,
} from "./providerContract.ts";
class PstackPackError extends Schema.TaggedError<PstackPackError>()("PstackPackError", {
  path: Schema.String,
  operation: Schema.Literals(["materialize", "catalog"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Unable to ${this.operation} the plugin skill pack.`;
  }
}

const isPstackPackError = Schema.is(PstackPackError);

/** The plugin is not running, so a harness's own pstack install is still in charge. */
const ABSENT_REASONS = ["not-installed", "disabled", "starting", "not-started"] as const;

class PstackProviderError extends Schema.TaggedError<PstackProviderError>()("PstackProviderError", {
  prefix: Schema.String,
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
        return `The ${this.prefix} plugin is not installed. Install ${this.prefix} in Settings → Plugins, then restart T3 Code.`;
      case "disabled":
        return `The ${this.prefix} plugin is off. Enable ${this.prefix} in Settings → Plugins, then restart T3 Code. If it is already enabled, update it there.`;
      case "starting":
        return `The ${this.prefix} plugin is still starting. Try again in a moment.`;
      case "not-started":
        return `The ${this.prefix} plugin did not start. Open ${this.prefix} in Settings → Plugins, or restart T3 Code.`;
      case "incompatible":
        return `The installed ${this.prefix} plugin does not work with this version of T3 Code. Update ${this.prefix} in Settings → Plugins, then restart T3 Code.`;
      case "no-project":
        return `The ${this.prefix} plugin needs a project before it can supply skills.`;
      case "timed-out":
        return `The ${this.prefix} plugin did not supply its skills in time. Try again.`;
      case "failed":
        return `The ${this.prefix} plugin failed to supply its skills. Open ${this.prefix} in Settings → Plugins, or restart T3 Code.`;
      case "invalid-result":
        return `The ${this.prefix} plugin supplied an invalid pack. Update ${this.prefix} in Settings → Plugins, then restart T3 Code.`;
    }
  }
}

const isPstackProviderError = Schema.is(PstackProviderError);
const isAbsent = (error: unknown) =>
  isPstackProviderError(error) && ABSENT_REASONS.some((reason) => reason === error.reason);

const decodeProviderResponse = Schema.decodeUnknownEffect(PstackProviderResponse);
const MAX_PROVIDER_PACK_BYTES = 64 * 1024 * 1024;
const MIN_PROVIDER_CHUNK_BYTES = 16 * 1024;
const isProviderPackPath = (packPath: string) =>
  !packPath.toLowerCase().startsWith(".t3-") &&
  !/[\\:\0]/.test(packPath) &&
  packPath.split("/").every((part) => part !== "" && part !== "." && part !== "..");

const providerPrincipal: FeatureRuntime.FeaturePrincipal = {
  sessionId: "t3:skill-packs",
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
  const importLegacyModels = yield* makeLegacyModelsImport;
  yield* featureHost.bound.pipe(
    Effect.flatMap(({ runtime }) =>
      runtime.catalogChanges.pipe(
        Stream.runForEach((catalog) => importLegacyModels(runtime, catalog)),
      ),
    ),
    Effect.forkScoped,
  );
  const makeMaterializer = Effect.fn("PstackPack.makeMaterializer")(function* (prefix: string) {
    const directory =
      prefix === PSTACK_SKILL_PREFIX
        ? path.join(config.stateDir, "pstack")
        : path.join(config.stateDir, "plugin-skill-packs", prefix);
    const packDir = path.join(directory, `pack-v${PSTACK_LAYOUT_VERSION}`);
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
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clean plugin skill pack files", cause),
          ),
        );
    });
    const prune = Effect.fn("PstackPack.prune")(
      function* () {
        const entries = yield* fs.readDirectory(directory);
        for (const entry of entries) {
          const owner = /^\.pack-(?:tmp|trash)-(\d+)-/.exec(entry);
          if (owner && !isProcessAlive(Number(owner[1])))
            yield* remove(path.join(directory, entry));
        }
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not prune plugin skill pack files", cause),
      ),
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
            name: `${prefix}:${folder}`,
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
        return { skills, packDir };
      },
      Effect.mapError((cause) =>
        isPstackPackError(cause)
          ? cause
          : new PstackPackError({ path: packDir, operation: "catalog", cause }),
      ),
    );
    let cached:
      | { hash: string; marker: string; metadata: Effect.Success<ReturnType<typeof readMetadata>> }
      | undefined;
    const materializeLock = yield* Semaphore.make(1);
    const readStampedMetadata = Effect.fn("PstackPack.readStampedMetadata")(function* (
      hash: string,
      marker: string,
    ) {
      const metadata =
        cached?.hash === hash && cached.marker === marker
          ? cached.metadata
          : yield* readMetadata(packDir);
      if (!(yield* matchesStamp(hash, marker)))
        return yield* new PstackPackError({
          path: packDir,
          operation: "materialize",
          cause: "Pack changed while reading",
        });
      cached = { hash, marker, metadata };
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
                      Effect.logWarning("Could not clean the replaced plugin skill pack", cause),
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
      function* (
        binding: PstackFeatureBinding,
        plugin: ServerFeaturePlugin,
        projectId: ProjectId | undefined,
      ) {
        const failed = (reason: PstackProviderError["reason"]) =>
          new PstackProviderError({ prefix, reason });
        const { releaseId, generation, pluginId } = plugin;
        const operation = skillPackOperation(plugin);
        if (operation === undefined || generation === undefined)
          return yield* failed("incompatible");
        const marker = `${pluginId} ${releaseId}`;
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
                      pluginId,
                      releaseId,
                      generation,
                      operationId: operation.localId,
                      operationVersion: operation.version,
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
                      Effect.logWarning("Plugin skill pack operation failed", { code: error.code }),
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
                new Set(index.files.map((file) => file.path.normalize().toLowerCase())).size !==
                  index.files.length ||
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
        cached = { hash, marker, metadata };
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
    return readPack;
  });

  type Materializer = Effect.Success<ReturnType<typeof makeMaterializer>>;
  const materializers = new Map<string, Materializer>();
  const materializersLock = yield* Semaphore.make(1);
  const readPack = Effect.fn("PstackPack.readPluginPack")(function* (
    prefix: string,
    binding: PstackFeatureBinding | undefined,
    plugin: ServerFeaturePlugin | undefined,
    projectId?: ProjectId,
  ) {
    const failed = (reason: PstackProviderError["reason"]) =>
      new PstackProviderError({ prefix, reason });
    if (binding === undefined) return yield* failed("starting");
    if (plugin === undefined) return yield* failed("not-installed");
    if (!plugin.available) {
      const status = plugin.startup?.status;
      return yield* failed(
        status === undefined
          ? "disabled"
          : status === "starting" || status === "waiting"
            ? "starting"
            : "not-started",
      );
    }
    if (plugin.skillPack?.prefix !== prefix) return yield* failed("incompatible");
    const materialize = yield* materializersLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = materializers.get(prefix);
        if (existing !== undefined) return existing;
        const created = yield* makeMaterializer(prefix);
        materializers.set(prefix, created);
        return created;
      }),
    );
    return yield* materialize(binding, plugin, projectId);
  });

  const warnedDuplicates = new Set<string>();
  const activePacks = Effect.fn("PstackPack.activePacks")(function* (
    entries: ReadonlyArray<ServerFeaturePlugin>,
  ) {
    const packs = new Map<string, ServerFeaturePlugin>();
    const duplicates = new Set<string>();
    for (const plugin of entries) {
      const prefix = plugin.skillPack?.prefix;
      if (!plugin.available || prefix === undefined) continue;
      const winner = packs.get(prefix);
      if (winner === undefined) {
        packs.set(prefix, plugin);
        continue;
      }
      const key = `${prefix}:${winner.pluginId}:${plugin.pluginId}`;
      duplicates.add(key);
      if (!warnedDuplicates.has(key)) {
        warnedDuplicates.add(key);
        yield* Effect.logWarning("Plugins declare the same skill pack prefix; using the first", {
          prefix,
          winner: winner.pluginId,
          ignored: plugin.pluginId,
        });
      }
    }
    for (const key of warnedDuplicates) if (!duplicates.has(key)) warnedDuplicates.delete(key);
    return packs;
  });

  const getCatalog = Effect.fn("PstackPack.catalog")(
    function* () {
      const binding = featureHost.current();
      if (binding === undefined) return undefined;
      const plugins = binding.runtime.catalog;
      yield* importLegacyModels(binding.runtime, plugins);
      const packs = yield* activePacks(plugins);
      if (packs.has(PSTACK_SKILL_PREFIX) && !(yield* settings.getSettings).pstackEnabled) {
        packs.delete(PSTACK_SKILL_PREFIX);
      }
      const skills = (yield* Effect.forEach(
        [...packs],
        ([prefix, plugin]) =>
          readPack(prefix, binding, plugin).pipe(
            Effect.map((pack) => pack.skills),
            Effect.catch((error) => {
              const ordinary = isPstackProviderError(error) && error.reason === "no-project";
              return (
                ordinary ? Effect.void : Effect.logWarning("Plugin skills are unavailable", error)
              ).pipe(Effect.as([]));
            }),
          ),
        { concurrency: 4 },
      )).flat();
      return skills.length === 0 ? undefined : skills;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Plugin skill catalog is unavailable", cause).pipe(Effect.as(undefined)),
    ),
  );
  const catalogUpdates = Stream.unwrap(
    featureHost.bound.pipe(
      Effect.map((binding) =>
        Stream.merge(binding.runtime.catalogChanges, binding.firstProject).pipe(
          Stream.mapEffect(() => getCatalog()),
        ),
      ),
    ),
  );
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
      const plan = planPluginSkills(input, message);
      const locator =
        !plan?.skillNames.some((name) => name.startsWith(`${PSTACK_SKILL_PREFIX}:`)) &&
        mentionsPstack(input, message);
      if (plan === undefined && !locator) return input;
      const binding = featureHost.current();
      const plugins = binding?.runtime.catalog ?? [];
      const active = yield* activePacks(plugins);
      const namesByPrefix = new Map<string, string[]>();
      for (const name of plan?.skillNames ?? []) {
        const prefix = name.slice(0, name.indexOf(":"));
        if (
          prefix !== PSTACK_SKILL_PREFIX &&
          !plugins.some((entry) => entry.skillPack?.prefix === prefix)
        )
          continue;
        const names = namesByPrefix.get(prefix) ?? [];
        names.push(name);
        namesByPrefix.set(prefix, names);
      }
      if (locator) namesByPrefix.set(PSTACK_SKILL_PREFIX, []);
      if (namesByPrefix.size === 0) return input;
      if (binding) yield* importLegacyModels(binding.runtime, plugins);
      const currentSettings = yield* settings.getSettings;
      const readProviders = yield* Effect.cached(
        readOrchestrationProviders().pipe(
          Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
          Effect.provideService(ProviderAdapterRegistry.ProviderAdapterRegistryV2, adapters),
        ),
      );
      const consumed = new Set<string>();
      const expansions: string[] = [];
      for (const [prefix, requested] of namesByPrefix) {
        if (prefix === PSTACK_SKILL_PREFIX && !currentSettings.pstackEnabled) continue;
        const plugin =
          active.get(prefix) ??
          plugins.find((entry) => entry.skillPack?.prefix === prefix) ??
          (prefix === PSTACK_SKILL_PREFIX
            ? plugins.find((entry) => entry.pluginId === PSTACK_PLUGIN_ID)
            : undefined);
        const expansion = yield* Effect.gen(function* () {
          const pack = yield* readPack(prefix, binding, plugin, input.projectId);
          if (requested.length === 0) return formatPstackLocator(pack.packDir);
          const names = requested.filter((name) =>
            pack.skills.some((skill) => skill.name === name),
          );
          if (names.length === 0) return undefined;
          if (
            (prefix === PSTACK_SKILL_PREFIX || plugin?.modelRoles?.length) &&
            input.supportsOrchestrationTools === false
          ) {
            for (const name of names) consumed.add(name);
            return `${prefix} is unavailable: this session does not expose T3 orchestration tools. Use a T3-managed session to run this workflow.`;
          }
          const roles = plugin?.modelRoles?.length
            ? yield* readProviders.pipe(
                Effect.map((live) =>
                  resolveModelRoles([plugin], {
                    ...live,
                    settings: currentSettings,
                    parentSelection: input.parentModelSelection,
                    providers: live.providers.map((provider) => ({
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
                ),
              )
            : [];
          for (const name of names) consumed.add(name);
          return formatSkillPackBlock({
            prefix,
            packDir: pack.packDir,
            skillNames: names.map((name) => name.slice(prefix.length + 1)),
            roles,
          });
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (
                isAbsent(error) &&
                (requested.length === 0 ||
                  (yield* hasNativeSkill(input.parentModelSelection, requested)))
              )
                return undefined;
              yield* Effect.logWarning("Plugin skill expansion is unavailable", error);
              const reason =
                isPstackPackError(error) || isPstackProviderError(error)
                  ? error.message
                  : "Could not read providers.";
              return `${prefix} is unavailable: ${reason}`;
            }),
          ),
        );
        if (expansion !== undefined) expansions.push(expansion);
      }
      if (expansions.length === 0) return input;
      const expansion = expansions.join("\n\n");
      return plan !== undefined && consumed.size > 0
        ? plan.apply(consumed, expansion)
        : { ...input, text: `${locator ? input.text.trimEnd() : input.text}\n\n${expansion}` };
    },
    (effect, input, message) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          const label = mentionsPstack(input, message) ? PSTACK_SKILL_PREFIX : "Plugin skills";
          return Effect.logWarning("Plugin skill expansion is unavailable", cause).pipe(
            Effect.as({
              ...input,
              text: `${input.text}\n\n${label} is unavailable: Could not read settings or providers.`,
            }),
          );
        }),
      ),
  );
  return PstackPack.of({ catalog: getCatalog(), catalogUpdates, expandComposer });
});

export const layer = Layer.effect(PstackPack, make());
