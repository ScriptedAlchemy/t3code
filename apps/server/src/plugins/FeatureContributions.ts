import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import {
  FeatureContextReadError,
  type FeatureContextInvocation,
  type FeatureContextRequest,
} from "@t3tools/plugin-api/feature-context";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  FeatureDomainReadError,
  type FeatureInvocation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import type { FeatureServices } from "@t3tools/plugin-api/feature-services";
import { FeatureProjectRepositories, type WorkspaceAccess } from "./FeatureProjectRepositories.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ContextDeliveryStore, type ContextDeliveryError } from "./ContextDeliveryStore.ts";
import { ContextRegistry, type ContextRegistrationInput } from "./ContextRegistry.ts";
import { DomainCommit } from "./DomainCommit.ts";
import { DomainRegistry } from "./DomainRegistry.ts";
import { FeatureCheckoutIdentity } from "./FeatureCheckoutIdentity.ts";
import type { BoundTaskResources } from "./FeatureTaskResources.ts";
import type { ProjectStorageBinding } from "./FeatureProjectStorageStore.ts";
import type { QueryProjectWorker } from "./FeatureProjectWorkers.ts";
import {
  makeThreadWorkerQuery,
  type BindThreadRepositoryQuery,
} from "./FeatureWorkerInvocation.ts";
import { FinalizationContributions } from "./FinalizationContributions.ts";
import { TaskRegistry } from "./TaskRegistry.ts";
import { ThreadPolicyRegistry } from "./ThreadPolicyRegistry.ts";

interface Contributions {
  readonly release: FeaturePluginRelease;
  readonly plugin: Pick<ServerFeaturePlugin, "domains" | "contexts" | "threadKinds">;
  readonly generation: string;
  readonly services: FeatureServices["Service"];
  readonly projectStorage: ProjectStorageBinding;
  readonly resources?: BoundTaskResources;
  readonly queryWorker: QueryProjectWorker | undefined;
  readonly workspaceAccess?: WorkspaceAccess;
  readonly bindEvidence: ContextRegistrationInput["evidence"];
  readonly bindProjectEvidence?: ContextRegistrationInput["projectEvidence"] | undefined;
  readonly isCurrent: () => boolean;
  /** Durable tasks become claimable only once the host publishes the whole selection. */
  readonly isPublished?: () => boolean;
  readonly isOpen: () => boolean;
}

class MissingHostService extends Schema.TaggedError<MissingHostService>()("MissingHostService", {
  service: Schema.String,
}) {}

export type ReadDomain = (
  scope: PluginOperationScope,
) => FeatureInvocation["Service"]["readDomainSnapshot"];

const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });

function contextInvocation(
  request: FeatureContextRequest,
  pluginId: string,
  deliveries: ContextDeliveryStore["Service"],
  readDomain: ReadDomain,
  isCurrent: () => boolean,
): FeatureContextInvocation["Service"] {
  const verify = Effect.suspend(() =>
    isCurrent() ? Effect.void : Effect.fail(new FeatureContextReadError({ reason: "unavailable" })),
  );
  const read = <A>(action: Effect.Effect<A, ContextDeliveryError>) =>
    verify.pipe(
      Effect.andThen(
        action.pipe(
          Effect.tapError((error) =>
            Effect.logDebug("Feature context journal read failed", { reason: error.reason }),
          ),
          Effect.mapError(
            (error) =>
              new FeatureContextReadError({
                reason: error.reason === "storage" ? "internal" : "unavailable",
              }),
          ),
        ),
      ),
      Effect.tap(() => verify),
    );
  const queryDeliveries: FeatureContextInvocation["Service"]["queryDeliveries"] = (query) =>
    read(deliveries.query(request.scope, pluginId, query));
  const verifyDomain = Effect.suspend(() =>
    isCurrent() ? Effect.void : Effect.fail(unavailable()),
  );
  const snapshot = readDomain(request.scope);
  return {
    scope: request.scope,
    readDomainSnapshot: (domainId) =>
      verifyDomain.pipe(
        Effect.andThen(snapshot(domainId)),
        Effect.tap(() => verifyDomain),
      ),
    readNativeSession: read(deliveries.readNativeSession(request)),
    readDeliveries: queryDeliveries({ limit: 100 }).pipe(
      Effect.map((page) => Object.freeze(page.items.map(({ receipt }) => Object.freeze(receipt)))),
    ),
    queryDeliveries,
    readDeliveryObservations: (query) =>
      read(deliveries.observations(request.scope, pluginId, query)),
  };
}

/** Register in the candidate's scope. Lookups stay unavailable until activation publishes it. */
export const registerFeatureContributions = Effect.fn("FeatureRuntime.registerContributions")(
  function* (input: Contributions) {
    const { release, plugin, generation, services, projectStorage, bindEvidence, isCurrent } =
      input;
    const { pluginId, releaseId } = release;
    let readDomain: ReadDomain = () => () => Effect.fail(unavailable());
    let notify = Effect.void;
    if (plugin.domains?.length) {
      const registry = yield* Effect.serviceOption(DomainRegistry);
      const tasks = yield* Effect.serviceOption(TaskRegistry);
      const commits = yield* Effect.serviceOption(DomainCommit);
      if (Option.isNone(registry) || Option.isNone(tasks) || Option.isNone(commits))
        return yield* new MissingHostService({ service: "domains" });
      const repositories = yield* Effect.serviceOption(FeatureProjectRepositories);
      const checkouts = yield* Effect.serviceOption(FeatureCheckoutIdentity);
      const { queryWorker } = input;
      // A command can name only a repository that T3 registers for its own thread.
      const bindThreadRepositoryQuery: BindThreadRepositoryQuery | undefined =
        queryWorker && Option.isSome(repositories) && Option.isSome(checkouts)
          ? (bound) =>
              makeThreadWorkerQuery({
                ...bound,
                query: queryWorker,
                projectFolder: release.evidence?.projectFolder === true,
                checkouts: checkouts.value,
                repositories: repositories.value,
              })
          : undefined;
      for (const domain of plugin.domains) {
        const registration = yield* registry.value.register({
          pluginId,
          releaseId,
          generation,
          domain,
          ...(input.resources && { resources: input.resources }),
          projectStorage,
          ...(input.workspaceAccess && { workspaceAccess: input.workspaceAccess }),
          getQueryWorker: () => input.queryWorker,
          ...(bindThreadRepositoryQuery && { bindThreadRepositoryQuery }),
          wakesThreads: release.threadWake !== undefined,
          isAdmitted: isCurrent,
        });
        const { isPublished } = input;
        yield* tasks.value.register(
          isPublished === undefined
            ? registration
            : { ...registration, isCurrent: () => isPublished() && registration.isCurrent() },
          services,
          bindEvidence,
          projectStorage,
        );
      }
      notify = tasks.value.notifyAvailable;
      readDomain = (scope) =>
        Effect.fn("FeatureInvocation.readDomainSnapshot")(function* (domainId) {
          const registration = registry.value.get(pluginId, domainId);
          if (!registration || !isCurrent() || registration.generation !== generation)
            return yield* unavailable();
          const snapshot = yield* commits.value.snapshot({ pluginId, domainId, scope }).pipe(
            Effect.mapError(
              (error) =>
                new FeatureDomainReadError({
                  reason:
                    error.reason === "incompatible"
                      ? "incompatible"
                      : error.reason === "storage"
                        ? "internal"
                        : "unavailable",
                }),
            ),
          );
          if (!registration.isCurrent() || !isCurrent()) return yield* unavailable();
          return snapshot;
        });
    }
    if (plugin.contexts?.length) {
      const registry = yield* Effect.serviceOption(ContextRegistry);
      const deliveries = yield* Effect.serviceOption(ContextDeliveryStore);
      if (Option.isNone(registry) || Option.isNone(deliveries))
        return yield* new MissingHostService({ service: "context delivery" });
      const query =
        release.evidence &&
        bindEvidence &&
        release.projectWorkers?.some(({ resources }) =>
          resources?.some(({ protocol }) => protocol !== undefined),
        )
          ? input.queryWorker
          : undefined;
      const checkouts =
        query === undefined
          ? undefined
          : yield* Effect.serviceOption(FeatureCheckoutIdentity).pipe(
              Effect.map(Option.getOrUndefined),
            );
      for (const implementation of plugin.contexts) {
        yield* registry.value.register({
          pluginId,
          releaseId,
          generation,
          declaration: implementation.declaration,
          implementation,
          isCurrent,
          projectStorage: projectStorage.reader,
          services,
          ...(bindEvidence && { evidence: bindEvidence }),
          ...(input.bindProjectEvidence && { projectEvidence: input.bindProjectEvidence }),
          ...(query && checkouts && { projectWorker: { query, checkouts } }),
          ...(release.evidence && { evidenceVersion: release.evidence.version }),
          invocation: (request, current) =>
            contextInvocation(request, pluginId, deliveries.value, readDomain, current),
        });
      }
    }
    if (plugin.threadKinds?.length) {
      const registry = yield* Effect.serviceOption(ThreadPolicyRegistry);
      if (Option.isNone(registry))
        return yield* new MissingHostService({ service: "thread policy" });
      for (const implementation of plugin.threadKinds) {
        yield* registry.value.register({
          pluginId,
          releaseId,
          generation,
          implementation,
          isCurrent,
        });
      }
    }
    if (release.finalizations?.length) {
      const finalizations = yield* Effect.serviceOption(FinalizationContributions);
      if (Option.isNone(finalizations))
        return yield* new MissingHostService({ service: "finalization" });
      // Install durable definitions last, after every handler and registry has succeeded.
      yield* finalizations.value.install(release, input.isOpen);
    }
    // Only expose the public command signatures of domains that registered successfully.
    const domains = plugin.domains?.map(({ declaration: { localId, stateVersion, commands } }) =>
      Object.freeze({
        localId,
        stateVersion,
        commands: Object.freeze(
          commands.map(({ localId, version, scope, confirm }) =>
            Object.freeze({
              localId,
              version,
              ...(scope && { scope }),
              ...(confirm && { confirm }),
            }),
          ),
        ),
      }),
    );
    return { readDomain, notify, domains: domains && Object.freeze(domains) };
  },
);
