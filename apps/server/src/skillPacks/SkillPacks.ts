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
import { resolveModelRoles } from "@t3tools/shared/modelRoles";
import { readOrchestrationProviders } from "../provider/orchestrationTargets.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import {
  formatSkillPackBlock,
  formatSkillPackLocator,
  findSkillPackReferences,
} from "./composer.ts";
import { SkillPackHost, skillPackOperation, type SkillPackBinding } from "./SkillPackHost.ts";
import {
  MAX_PROVIDER_PACK_BYTES,
  isProviderPackPath,
  SKILL_PACK_LAYOUT_VERSION,
  SkillPackProviderResponse,
  skillPackHash,
} from "@t3tools/plugin-api/feature-skill-pack";

class SkillPackError extends Schema.TaggedError<SkillPackError>()("SkillPackError", {
  path: Schema.String,
  operation: Schema.Literals(["materialize", "catalog"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Unable to ${this.operation} the plugin skill pack.`;
  }
}

const isSkillPackError = Schema.is(SkillPackError);

/** The plugin is not running, so a harness's own copy of the pack is still in charge. */
const ABSENT_REASONS = ["disabled", "starting", "not-started"] as const;

class SkillPackProviderError extends Schema.TaggedError<SkillPackProviderError>()(
  "SkillPackProviderError",
  {
    prefix: Schema.String,
    reason: Schema.Literals([
      ...ABSENT_REASONS,
      "changed",
      "incompatible",
      "no-project",
      "timed-out",
      "failed",
      "invalid-result",
    ]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "disabled":
        return `The ${this.prefix} plugin is off. Enable ${this.prefix} in Settings → Plugins, then restart T3 Code. If it is already enabled, update it there.`;
      case "starting":
        return `The ${this.prefix} plugin is still starting. Try again in a moment.`;
      case "not-started":
        return `The ${this.prefix} plugin did not start. Open ${this.prefix} in Settings → Plugins, or restart T3 Code.`;
      case "changed":
        return `The ${this.prefix} plugin changed. Try again.`;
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

const isSkillPackProviderError = Schema.is(SkillPackProviderError);
const isAbsent = (error: unknown) =>
  isSkillPackProviderError(error) && ABSENT_REASONS.some((reason) => reason === error.reason);

const decodeProviderResponse = Schema.decodeUnknownEffect(SkillPackProviderResponse);
const MIN_PROVIDER_CHUNK_BYTES = 16 * 1024;

const providerPrincipal: FeatureRuntime.FeaturePrincipal = {
  sessionId: "t3:skill-packs",
  scopes: [AuthOrchestrationReadScope],
};

export const bindFeatureRuntime = Effect.fn("SkillPacks.bindFeatureRuntime")(function* (
  runtime: SkillPackBinding["runtime"],
) {
  const host = yield* SkillPackHost;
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

export class SkillPacks extends Context.Service<
  SkillPacks,
  {
    readonly catalog: Effect.Effect<ReadonlyArray<ServerProviderSkill> | undefined>;
    /** The catalog again whenever the plugin's state may have changed it. */
    readonly catalogUpdates: Stream.Stream<ReadonlyArray<ServerProviderSkill> | undefined>;
    /** Whether a message needs `expandComposer`, so a caller can skip loading what it takes. */
    readonly references: (
      input: Parameters<typeof findSkillPackReferences>[0],
      message: Parameters<typeof findSkillPackReferences>[1],
    ) => boolean;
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
>()("t3/skillPacks/SkillPacks") {}

const make = Effect.fn("SkillPacks.make")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const featureHost = yield* SkillPackHost;
  const makeMaterializer = Effect.fn("SkillPacks.makeMaterializer")(function* (prefix: string) {
    const directory = path.join(config.stateDir, "plugin-skill-packs", prefix);
    const packDir = path.join(directory, `pack-v${SKILL_PACK_LAYOUT_VERSION}`);
    const stampPath = path.join(packDir, ".t3-skill-pack-hash");
    // Names the plugin release that wrote the pack, so a restart reuses it without a call.
    const providerPath = path.join(packDir, ".t3-skill-pack-provider");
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
    const matchesStamp = Effect.fn("SkillPacks.matchesStamp")(function* (
      hash: string,
      marker: string,
    ) {
      return (yield* readStamp) === hash && (yield* readProviderMarker) === marker;
    });
    const remove = Effect.fn("SkillPacks.remove")(function* (target: string) {
      yield* fs
        .remove(target, { recursive: true, force: true })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not clean plugin skill pack files", cause),
          ),
        );
    });
    const prune = Effect.fn("SkillPacks.prune")(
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
    const readMetadata = Effect.fn("SkillPacks.readMetadata")(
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
            ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
              ? { userInvocable: false }
              : {}),
          });
        }
        return { skills, packDir };
      },
      Effect.mapError((cause) =>
        isSkillPackError(cause)
          ? cause
          : new SkillPackError({ path: packDir, operation: "catalog", cause }),
      ),
    );
    let cached:
      | { hash: string; marker: string; metadata: Effect.Success<ReturnType<typeof readMetadata>> }
      | undefined;
    const materializeLock = yield* Semaphore.make(1);
    const readStampedMetadata = Effect.fn("SkillPacks.readStampedMetadata")(function* (
      hash: string,
      marker: string,
    ) {
      const metadata =
        cached?.hash === hash && cached.marker === marker
          ? cached.metadata
          : yield* readMetadata(packDir);
      if (!(yield* matchesStamp(hash, marker)))
        return yield* new SkillPackError({
          path: packDir,
          operation: "materialize",
          cause: "Pack changed while reading",
        });
      cached = { hash, marker, metadata };
      return metadata;
    });
    /** Fills a private directory, then swaps it in for the published pack. */
    const publish = <E>(
      fill: (temporary: string) => Effect.Effect<string, E>,
      marker: string,
      isOwner: () => boolean,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const temporary = yield* Effect.acquireRelease(
            fs.makeTempDirectory({ directory, prefix: `.pack-tmp-${process.pid}-` }),
            remove,
          );
          const trash = temporary.replace(/\.pack-tmp-([^/\\]+)$/, ".pack-trash-$1");
          const hash = yield* fill(temporary);
          const metadata = yield* readMetadata(temporary);
          yield* fs.writeFileString(path.join(temporary, ".t3-skill-pack-hash"), hash);
          yield* fs.writeFileString(path.join(temporary, ".t3-skill-pack-provider"), marker);
          if (yield* matchesStamp(hash, marker)) return { hash, metadata };
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (!isOwner())
                return yield* new SkillPackProviderError({ prefix, reason: "changed" });
              // Invalidate pending expansions before the shared path can change.
              cached = undefined;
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
            return yield* new SkillPackError({
              path: packDir,
              operation: "materialize",
              cause: "Pack changed during publication",
            });
          return { hash, metadata };
        }),
      );
    const readPack = Effect.fn("SkillPacks.readPack")(
      function* (
        binding: SkillPackBinding,
        plugin: ServerFeaturePlugin,
        projectId: ProjectId | undefined,
      ) {
        const failed = (reason: SkillPackProviderError["reason"]) =>
          new SkillPackProviderError({ prefix, reason });
        const { releaseId, generation, pluginId } = plugin;
        const operation = skillPackOperation(plugin);
        if (operation === undefined || generation === undefined)
          return yield* failed("incompatible");
        const isOwner = () => {
          const owner = binding.runtime.catalog.find(
            (entry) => entry.available && entry.skillPack?.prefix === prefix,
          );
          return (
            featureHost.current() === binding &&
            owner?.pluginId === pluginId &&
            owner.releaseId === releaseId &&
            owner.generation === generation
          );
        };
        if (!isOwner()) return yield* failed("changed");
        const snapshot = (metadata: Effect.Success<ReturnType<typeof readMetadata>>) => ({
          ...metadata,
          isCurrent: () => cached?.metadata === metadata && isOwner(),
        });
        const marker = `${pluginId} ${releaseId}`;
        yield* fs.makeDirectory(directory, { recursive: true });
        const stamp = yield* readStamp;
        if (stamp !== undefined && (yield* readProviderMarker) === marker)
          return snapshot(yield* readStampedMetadata(stamp, marker));
        const project = projectId ?? (yield* binding.anyProject);
        if (project === undefined) return yield* failed("no-project");
        const { hash, metadata } = yield* publish(
          Effect.fn("SkillPacks.fillFromProvider")(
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
              if (skillPackHash(entries) !== index.hash) return yield* failed("invalid-result");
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
          isOwner,
        );
        cached = { hash, marker, metadata };
        return snapshot(metadata);
      },
      Effect.mapError((cause) =>
        isSkillPackProviderError(cause) || isSkillPackError(cause)
          ? cause
          : new SkillPackError({ path: directory, operation: "materialize", cause }),
      ),
      materializeLock.withPermits(1),
      Effect.tap(() => prune()),
    );
    return readPack;
  });

  type Materializer = Effect.Success<ReturnType<typeof makeMaterializer>>;
  const materializers = new Map<string, Materializer>();
  const materializersLock = yield* Semaphore.make(1);
  const readPack = Effect.fn("SkillPacks.readPluginPack")(function* (
    prefix: string,
    binding: SkillPackBinding,
    plugin: ServerFeaturePlugin,
    projectId?: ProjectId,
  ) {
    if (!plugin.available) {
      const status = plugin.startup?.status;
      return yield* new SkillPackProviderError({
        prefix,
        reason:
          status === undefined
            ? "disabled"
            : status === "starting" || status === "waiting"
              ? "starting"
              : "not-started",
      });
    }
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
  const activePacks = Effect.fn("SkillPacks.activePacks")(function* (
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

  const getCatalog = Effect.fn("SkillPacks.catalog")(
    function* () {
      const binding = featureHost.current();
      if (binding === undefined) return undefined;
      const plugins = binding.runtime.catalog;
      const packs = yield* activePacks(plugins);
      const results = yield* Effect.forEach(
        [...packs],
        ([prefix, plugin]) =>
          readPack(prefix, binding, plugin).pipe(
            Effect.catch((error) => {
              const ordinary = isSkillPackProviderError(error) && error.reason === "no-project";
              return (
                ordinary ? Effect.void : Effect.logWarning("Plugin skills are unavailable", error)
              ).pipe(Effect.as(undefined));
            }),
          ),
        { concurrency: 4 },
      );
      const skills = results.flatMap((pack) => (pack?.isCurrent() ? pack.skills : []));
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

  const findReferences = (
    input: Parameters<typeof findSkillPackReferences>[0],
    message: Parameters<typeof findSkillPackReferences>[1],
  ) => {
    const binding = featureHost.current();
    if (binding === undefined) return undefined;
    const references = findSkillPackReferences(input, message, binding.runtime.catalog);
    return references && { ...references, binding };
  };

  const expandReferences = Effect.fn("SkillPacks.expandReferences")(
    function* (
      input: Parameters<SkillPacks["Service"]["expandComposer"]>[0],
      { plan, requested, binding }: NonNullable<ReturnType<typeof findReferences>>,
    ) {
      const currentSettings = yield* settings.getSettings;
      const readProviders = yield* Effect.cached(
        readOrchestrationProviders().pipe(
          Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
          Effect.provideService(ProviderAdapterRegistry.ProviderAdapterRegistryV2, adapters),
        ),
      );
      const consumed = new Set<string>();
      const expansions: Array<() => string> = [];
      for (const [prefix, { plugin, skillNames }] of requested) {
        const hasModelRoles = plugin.modelRoles !== undefined && plugin.modelRoles.length > 0;
        const expansion = yield* Effect.gen(function* () {
          const pack = yield* readPack(prefix, binding, plugin, input.projectId);
          const render = (names: readonly string[], format: () => string) => () => {
            if (!pack.isCurrent()) {
              const error = new SkillPackProviderError({ prefix, reason: "changed" });
              return `${prefix} is unavailable: ${error.message}`;
            }
            for (const name of names) consumed.add(name);
            return format();
          };
          if (skillNames.length === 0)
            return render([], () =>
              formatSkillPackLocator({ prefix, packDir: pack.packDir, hasModelRoles }),
            );
          const names = skillNames.filter((name) =>
            pack.skills.some((skill) => skill.name === name && skill.userInvocable !== false),
          );
          if (names.length === 0) return undefined;
          if (hasModelRoles && input.supportsOrchestrationTools === false) {
            return render(
              names,
              () =>
                `${prefix} is unavailable: this session does not expose T3 orchestration tools. Use a T3-managed session to run this workflow.`,
            );
          }
          const roles = hasModelRoles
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
          return render(names, () =>
            formatSkillPackBlock({
              prefix,
              packDir: pack.packDir,
              skillNames: names.map((name) => name.slice(prefix.length + 1)),
              roles,
            }),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (
                isAbsent(error) &&
                (yield* hasNativeSkill(input.parentModelSelection, skillNames))
              )
                return undefined;
              yield* Effect.logWarning("Plugin skill expansion is unavailable", error);
              const reason =
                isSkillPackError(error) || isSkillPackProviderError(error)
                  ? error.message
                  : "Could not read providers.";
              return () => `${prefix} is unavailable: ${reason}`;
            }),
          ),
        );
        if (expansion !== undefined) expansions.push(expansion);
      }
      if (expansions.length === 0) return input;
      // A later prefix or provider lookup may have yielded while an earlier pack changed.
      const expansion = expansions.map((render) => render()).join("\n\n");
      return plan !== undefined && consumed.size > 0
        ? plan.apply(consumed, expansion)
        : { ...input, text: `${input.text.trimEnd()}\n\n${expansion}` };
    },
    (effect, input, { requested }) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Plugin skill expansion is unavailable", cause).pipe(
            Effect.as({
              ...input,
              text: `${input.text}\n\n${[...requested.keys()].map((prefix) => `${prefix} is unavailable: Could not read settings or providers.`).join("\n\n")}`,
            }),
          ),
        ),
      ),
  );
  return SkillPacks.of({
    catalog: getCatalog(),
    catalogUpdates,
    references: (input, message) => findReferences(input, message) !== undefined,
    expandComposer: Effect.fn("SkillPacks.expandComposer")(function* (input, message) {
      const references = findReferences(input, message);
      return references === undefined ? input : yield* expandReferences(input, references);
    }),
  });
});

export const layer = Layer.effect(SkillPacks, make());
