import {
  AuthOrchestrationReadScope,
  PLUGIN_OPERATION_MAX_DEADLINE_MS,
  resolveProjectProviderInstanceEnabled,
  type ComposerContextRecord,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type ProjectId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import {
  parsePstackRoleDefinitions,
  pstackContentHash,
  pstackHash,
  pstackPackEntries,
  PSTACK_LAYOUT_VERSION,
  PSTACK_SKILL_PREFIX,
} from "@t3tools/pstack";
import { PSTACK_PROVIDER_OPERATION, PstackProviderResponse } from "@t3tools/pstack/provider";
import { parseSkillFrontmatter } from "@t3tools/shared/skillFrontmatter";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64 from "effect/encoding/Base64";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { readOrchestrationProviders } from "../provider/orchestrationTargets.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import { planPstackComposer, referencesPstack } from "./composer.ts";
import {
  formatPstackBlock,
  formatPstackLocator,
  migrateModelProviderInstances,
  parseModelsFile,
  resolveRoles,
} from "./pstackModels.ts";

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

class PstackProviderError extends Schema.TaggedError<PstackProviderError>()("PstackProviderError", {
  pluginId: Schema.String,
  reason: Schema.Literals([
    "not-installed",
    "not-running",
    "incompatible",
    "no-project",
    "timed-out",
    "failed",
    "invalid-result",
  ]),
}) {
  override get message() {
    const provider = `The pstack provider '${this.pluginId}'`;
    const setting = "T3CODE_PSTACK_PLUGIN selects it on this server.";
    switch (this.reason) {
      case "not-installed":
        return `${provider} is not installed. ${setting}`;
      case "not-running":
        return `${provider} is installed but not running. It may be disabled or still starting. ${setting}`;
      case "incompatible":
        return `${provider} has no compatible '${PSTACK_PROVIDER_OPERATION.localId}' operation. ${setting}`;
      case "no-project":
        return `${provider} needs a project before it can supply skills.`;
      case "timed-out":
        return `${provider} did not supply its pack in time.`;
      case "failed":
        return `${provider} failed to supply its pack.`;
      case "invalid-result":
        return `${provider} supplied an invalid pack.`;
    }
  }
}

const isPstackProviderError = Schema.is(PstackProviderError);

const decodeProviderResponse = Schema.decodeUnknownEffect(PstackProviderResponse);
// The bundled pack is about 4 MB; anything far larger is not a pstack pack.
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

export interface PstackFeatureBinding {
  readonly runtime: Pick<FeatureRuntime.FeatureRuntime["Service"], "catalog" | "invoke">;
  readonly environmentId: EnvironmentId;
  /** Provider reads are project-scoped; the composer catalog has no project of its own. */
  readonly anyProject: Effect.Effect<ProjectId | undefined>;
}

/** The feature runtime starts above orchestration, which needs this pack, so it binds late. */
export class PstackFeatureHost extends Context.Service<
  PstackFeatureHost,
  {
    readonly current: () => PstackFeatureBinding | undefined;
    readonly bind: (binding: PstackFeatureBinding) => Effect.Effect<void>;
  }
>()("t3/pstack/PstackPack/PstackFeatureHost") {}

const layerFeatureHost = Layer.sync(PstackFeatureHost, () => {
  let current: PstackFeatureBinding | undefined;
  return PstackFeatureHost.of({
    current: () => current,
    bind: Effect.fn("PstackFeatureHost.bind")((binding) =>
      Effect.sync(() => {
        current = binding;
      }),
    ),
  });
});

export const bindFeatureRuntime = Effect.fn("PstackPack.bindFeatureRuntime")(function* (
  runtime: PstackFeatureBinding["runtime"],
) {
  const host = yield* PstackFeatureHost;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  yield* host.bind({
    runtime,
    environmentId,
    anyProject: projects.list().pipe(
      Effect.map(
        (rows) => rows.find((row) => row.archivedAt === null && row.deletedAt === null)?.projectId,
      ),
      Effect.orElseSucceed(() => undefined),
    ),
  });
});

export class PstackPack extends Context.Service<
  PstackPack,
  {
    readonly catalog: Effect.Effect<ReadonlyArray<ServerProviderSkill> | undefined>;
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

const make = Effect.fn("PstackPack.make")(function* (sourceRoot?: string, pluginId?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const featureHost = yield* Effect.serviceOption(PstackFeatureHost);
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
  // Names the provider release that wrote the pack, so a restart reuses it without a call.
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
    marker?: string,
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
  let source: { root: string; hash: string } | undefined;
  let verifiedOwnStamp = false;
  let warnedForeignStamp: string | undefined;
  const readStampedMetadata = Effect.fn("PstackPack.readStampedMetadata")(function* (
    hash: string,
    marker?: string,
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
  const publish = <E>(fill: (temporary: string) => Effect.Effect<string, E>, marker?: string) =>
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
        if (marker !== undefined)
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
    function* () {
      if (source === undefined) {
        const root =
          sourceRoot ??
          (yield* ServerConfig.resolvePstackSourceRoot().pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ));
        source = {
          root,
          hash: yield* Effect.try({
            try: () => pstackContentHash(root),
            catch: (cause) => new PstackPackError({ path: root, operation: "materialize", cause }),
          }),
        };
      }
      const { root, hash } = source;
      yield* fs.makeDirectory(directory, { recursive: true });
      const stamp = yield* readStamp;
      if (stamp === hash && (yield* readProviderMarker) === undefined) {
        const metadata = yield* readStampedMetadata(hash);
        verifiedOwnStamp = true;
        return metadata;
      }
      // A second server version must not repeatedly replace this environment's working pack.
      if (verifiedOwnStamp && stamp !== undefined && /^[a-f0-9]{16}$/.test(stamp)) {
        const metadata = yield* readStampedMetadata(stamp).pipe(Effect.catch(() => Effect.void));
        if (metadata !== undefined) {
          if (warnedForeignStamp !== stamp) {
            yield* Effect.logWarning(
              "Another server version replaced pstack; using the pack on disk",
            );
            warnedForeignStamp = stamp;
          }
          return metadata;
        }
      }
      const { metadata } = yield* publish(
        Effect.fn("PstackPack.copyBundled")(function* (temporary) {
          const entries = yield* Effect.try({
            try: () => pstackPackEntries(root),
            catch: (cause) => new PstackPackError({ path: root, operation: "materialize", cause }),
          });
          for (const entry of entries) {
            const destination = path.join(temporary, entry.packPath);
            yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
            yield* fs.writeFile(destination, yield* fs.readFile(entry.sourcePath));
            yield* fs.chmod(destination, entry.executable ? 0o755 : 0o644);
          }
          return hash;
        }),
      );
      cached = { hash, metadata };
      verifiedOwnStamp = true;
      return metadata;
    },
    Effect.mapError((cause) =>
      isPstackPackError(cause)
        ? cause
        : new PstackPackError({ path: directory, operation: "materialize", cause }),
    ),
    Effect.retry({ times: 1 }),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const stamp = yield* readStamp;
        if (stamp === undefined || !/^[a-f0-9]{16}$/.test(stamp)) return yield* error;
        const metadata = yield* readStampedMetadata(stamp);
        yield* Effect.logWarning(
          "Could not update pstack; serving the stamped pack and retrying on the next read",
          error,
        );
        return metadata;
      }),
    ),
    materializeLock.withPermits(1),
    Effect.tap(() => prune()),
  );

  // A selected provider never falls back to the bundled pack, even when it is unavailable.
  const readProviderPack = Effect.fn("PstackPack.readProviderPack")(
    function* (pluginId: string, projectId: ProjectId | undefined) {
      const failed = (reason: PstackProviderError["reason"]) =>
        new PstackProviderError({ pluginId, reason });
      const binding = Option.getOrUndefined(featureHost)?.current();
      const plugin = binding?.runtime.catalog.find((entry) => entry.pluginId === pluginId);
      if (binding === undefined || plugin === undefined) return yield* failed("not-installed");
      const { releaseId, generation } = plugin;
      if (!plugin.available || generation === undefined) return yield* failed("not-running");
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
                    Effect.logWarning("pstack provider call failed", {
                      pluginId,
                      code: error.code,
                    }),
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
  const readSelectedPack = (projectId?: ProjectId) =>
    pluginId === undefined ? readPack() : readProviderPack(pluginId, projectId);

  const getCatalog = Effect.fn("PstackPack.catalog")(
    function* () {
      if (!(yield* settings.getSettings).pstackEnabled) return undefined;
      return (yield* readSelectedPack()).skills;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("pstack catalog is unavailable", cause).pipe(Effect.as(undefined)),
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
      const pack = yield* readSelectedPack(input.projectId);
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
  return PstackPack.of({ catalog: getCatalog(), expandComposer });
});

export const layerFromSource = (sourceRoot: string) => Layer.effect(PstackPack, make(sourceRoot));
export const layerFromProvider = (pluginId: string) =>
  Layer.effect(PstackPack, make(undefined, pluginId)).pipe(Layer.provideMerge(layerFeatureHost));
export const layer = Layer.effect(
  PstackPack,
  ServerConfig.pstackPluginId.pipe(Effect.flatMap((pluginId) => make(undefined, pluginId))),
).pipe(Layer.provideMerge(layerFeatureHost));
