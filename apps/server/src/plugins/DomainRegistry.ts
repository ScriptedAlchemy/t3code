import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import type { ProjectStorageBinding } from "./FeatureProjectStorageStore.ts";
import type { BoundTaskResources } from "./FeatureTaskResources.ts";
import * as Context from "effect/Context";
import type { WorkspaceAccess } from "./FeatureProjectRepositories.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { QueryProjectWorker } from "./FeatureProjectWorkers.ts";
import type { BindThreadRepositoryQuery } from "./FeatureWorkerInvocation.ts";

export interface PinnedDomainRegistration {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly generation: string;
  readonly domain: FeatureDomainImplementation;
  readonly scope: Scope.Scope;
  readonly resources?: BoundTaskResources;
  readonly projectStorage?: ProjectStorageBinding;
  readonly workspaceAccess?: WorkspaceAccess;
  readonly getQueryWorker?: () => QueryProjectWorker | undefined;
  /** Reads one repository registered for a command's thread. Absent when the host cannot list them. */
  readonly bindThreadRepositoryQuery?: BindThreadRepositoryQuery;
  /** The release declares `threadWake`, so its plans may wake threads. */
  readonly wakesThreads?: boolean;
  readonly isCurrent: () => boolean;
}

export class DomainRegistryError extends Schema.TaggedError<
  DomainRegistryError,
  { readonly brand: unique symbol }
>()("DomainRegistryError", {
  reason: Schema.Literals(["duplicate", "closed"]),
}) {}

export class DomainRegistry extends Context.Service<
  DomainRegistry,
  {
    readonly claimSelection: Effect.Effect<void, DomainRegistryError, Scope.Scope>;
    readonly get: (pluginId: string, domainId: string) => PinnedDomainRegistration | undefined;
    readonly entries: () => ReadonlyArray<PinnedDomainRegistration>;
    readonly register: (input: {
      readonly pluginId: string;
      readonly releaseId: string;
      readonly generation: string;
      readonly domain: FeatureDomainImplementation;
      readonly resources?: BoundTaskResources;
      readonly projectStorage?: ProjectStorageBinding;
      readonly workspaceAccess?: WorkspaceAccess;
      readonly getQueryWorker?: () => QueryProjectWorker | undefined;
      readonly bindThreadRepositoryQuery?: BindThreadRepositoryQuery;
      readonly wakesThreads?: boolean;
      readonly isAdmitted?: () => boolean;
    }) => Effect.Effect<PinnedDomainRegistration, DomainRegistryError, Scope.Scope>;
  }
>()("t3/plugins/DomainRegistry") {}

const keyOf = (pluginId: string, domainId: string) => `${pluginId}\0${domainId}`;

const make = Effect.sync(() => {
  const registrations = new Map<string, PinnedDomainRegistration>();
  let claimed = false;
  return DomainRegistry.of({
    // Even an empty selection rewrites scheduling and context declarations before any domain registers.
    claimSelection: Effect.acquireRelease(
      Effect.suspend(() => {
        if (claimed) return Effect.fail(new DomainRegistryError({ reason: "duplicate" }));
        claimed = true;
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          claimed = false;
        }),
    ),
    get: (pluginId, domainId) => {
      const registration = registrations.get(keyOf(pluginId, domainId));
      return registration?.isCurrent() ? registration : undefined;
    },
    entries: () => Object.freeze([...registrations.values()].filter((entry) => entry.isCurrent())),
    register: Effect.fn("DomainRegistry.register")(function* (input) {
      const scope = yield* Effect.scope;
      const key = keyOf(input.pluginId, input.domain.declaration.localId);
      let live = true;
      const registration: PinnedDomainRegistration = Object.freeze({
        pluginId: input.pluginId,
        releaseId: input.releaseId,
        generation: input.generation,
        domain: input.domain,
        ...(input.resources === undefined ? {} : { resources: input.resources }),
        ...(input.projectStorage === undefined ? {} : { projectStorage: input.projectStorage }),
        ...(input.workspaceAccess && { workspaceAccess: input.workspaceAccess }),
        ...(input.getQueryWorker === undefined ? {} : { getQueryWorker: input.getQueryWorker }),
        ...(input.bindThreadRepositoryQuery && {
          bindThreadRepositoryQuery: input.bindThreadRepositoryQuery,
        }),
        ...(input.wakesThreads && { wakesThreads: true }),
        scope,
        isCurrent: () =>
          live &&
          scope.state._tag !== "Closed" &&
          registrations.get(key) === registration &&
          (input.isAdmitted?.() ?? true),
      });
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          live = false;
          if (registrations.get(key) === registration) registrations.delete(key);
        }),
      );
      return yield* Effect.suspend(() => {
        if (!live) return Effect.fail(new DomainRegistryError({ reason: "closed" }));
        if (registrations.has(key))
          return Effect.fail(new DomainRegistryError({ reason: "duplicate" }));
        registrations.set(key, registration);
        return Effect.succeed(registration);
      });
    }),
  });
});

export const layer = Layer.effect(DomainRegistry, make);
