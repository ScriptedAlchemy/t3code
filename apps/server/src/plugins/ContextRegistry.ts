import type {
  FeatureContextDeclaration,
  FeatureContextImplementation,
  FeatureContextInvocation,
  FeatureContextRequest,
} from "@t3tools/plugin-api/feature-context";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import type {
  FeatureEvidence,
  FeatureEvidenceDeclaration,
  FeatureProjectEvidence,
} from "@t3tools/plugin-api/feature-evidence";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import type { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import type { FeatureServices } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { FeatureCheckoutIdentity } from "./FeatureCheckoutIdentity.ts";
import type { QueryProjectWorker } from "./FeatureProjectWorkers.ts";

export interface ContextDeclaration {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly declaration: FeatureContextDeclaration;
}

export interface ContextRegistrationInput extends ContextDeclaration {
  readonly generation: string;
  readonly implementation: FeatureContextImplementation;
  readonly projectStorage?: FeatureProjectStorage["Service"];
  readonly projectWorker?: {
    readonly query: QueryProjectWorker;
    readonly checkouts: FeatureCheckoutIdentity["Service"];
  };
  readonly services?: FeatureServices["Service"];
  readonly invocation: (
    request: FeatureContextRequest,
    isCurrent: () => boolean,
  ) => FeatureContextInvocation["Service"];
  readonly evidenceVersion?: (typeof FeatureEvidenceDeclaration.Type)["version"];
  /** Builds evidence for one operation scope; `isCurrent` is the registry's liveness check. */
  readonly evidence?: (
    scope: PluginOperationScope,
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureEvidence["Service"];
  readonly projectEvidence?: (
    projectId: PluginOperationScope["projectId"],
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureProjectEvidence["Service"];
  readonly isCurrent: () => boolean;
}

export interface ContextRegistration extends Omit<
  ContextRegistrationInput,
  "evidence" | "invocation" | "projectEvidence"
> {
  readonly invocation: (request: FeatureContextRequest) => FeatureContextInvocation["Service"];
  /** Evidence for one operation scope, valid only while this registration is current. */
  readonly evidence?: (scope: PluginOperationScope) => FeatureEvidence["Service"];
  readonly projectEvidence?: (
    projectId: PluginOperationScope["projectId"],
  ) => FeatureProjectEvidence["Service"];
  readonly closed: Deferred.Deferred<void>;
}

export class ContextRegistryError extends Schema.TaggedError<
  ContextRegistryError,
  { readonly brand: unique symbol }
>()("ContextRegistryError", { reason: Schema.Literals(["duplicate", "closed"]) }) {}

export class ContextRegistry extends Context.Service<
  ContextRegistry,
  {
    readonly configure: (selection: FeaturePluginSelection) => Effect.Effect<void>;
    readonly ready: Effect.Effect<void>;
    readonly finish: Effect.Effect<void>;
    readonly declarations: () => ReadonlyArray<ContextDeclaration>;
    /** Only a current registration of an enabled, declared context is visible. */
    readonly get: (pluginId: string, localId: string) => ContextRegistration | undefined;
    readonly register: (
      input: ContextRegistrationInput,
    ) => Effect.Effect<void, ContextRegistryError, Scope.Scope>;
  }
>()("t3/plugins/ContextRegistry") {}

const keyOf = (pluginId: string, localId: string) => `${pluginId}\0${localId}`;
const declaredKeyOf = (pluginId: string, releaseId: string, localId: string) =>
  `${pluginId}\0${releaseId}\0${localId}`;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const layer = Layer.effect(
  ContextRegistry,
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    let open = true;
    let declarations: ReadonlyArray<ContextDeclaration> = [];
    let declared: ReadonlySet<string> = new Set();
    // `holds` is the registrant's own liveness; a registration that no longer holds its key yields it.
    const registrations = new Map<
      string,
      { readonly registration: ContextRegistration; readonly holds: () => boolean }
    >();

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        open = false;
        const closing = [...registrations.values()];
        registrations.clear();
        return Effect.forEach(
          closing,
          ({ registration }) => Deferred.succeed(registration.closed, undefined),
          { discard: true },
        );
      }),
    );

    return ContextRegistry.of({
      configure: Effect.fn("ContextRegistry.configure")((selection) =>
        Effect.sync(() => {
          declarations = Object.freeze(
            selection.plugins
              .flatMap(({ enabled, release }) =>
                enabled
                  ? (release.contexts ?? []).map((declaration) =>
                      Object.freeze({
                        pluginId: release.pluginId,
                        releaseId: release.releaseId,
                        declaration,
                      }),
                    )
                  : [],
              )
              .sort(
                (a, b) =>
                  a.declaration.order - b.declaration.order ||
                  compareText(a.pluginId, b.pluginId) ||
                  compareText(a.declaration.localId, b.declaration.localId),
              ),
          );
          declared = new Set(
            declarations.map(({ pluginId, releaseId, declaration }) =>
              declaredKeyOf(pluginId, releaseId, declaration.localId),
            ),
          );
        }),
      ),
      ready: Deferred.await(ready),
      finish: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
      declarations: () => declarations,
      get: (pluginId, localId) => {
        const current = registrations.get(keyOf(pluginId, localId))?.registration;
        return current?.isCurrent() ? current : undefined;
      },
      register: Effect.fn("ContextRegistry.register")(function* (input) {
        const scope = yield* Effect.scope;
        const closed = yield* Deferred.make<void>();
        const { evidence, invocation, projectEvidence, ...fields } = input;
        const key = keyOf(input.pluginId, input.declaration.localId);
        const declaredKey = declaredKeyOf(
          input.pluginId,
          input.releaseId,
          input.declaration.localId,
        );
        let live = true;
        const holds = () => live && input.isCurrent();
        const isCurrent = () =>
          open &&
          registrations.get(key)?.registration === registration &&
          declared.has(declaredKey) &&
          holds();
        const registration: ContextRegistration = Object.freeze({
          ...fields,
          invocation: (request: FeatureContextRequest) => invocation(request, isCurrent),
          ...(evidence === undefined
            ? {}
            : {
                evidence: (operationScope: PluginOperationScope) =>
                  evidence(Object.freeze({ ...operationScope }), Effect.sync(isCurrent)),
              }),
          ...(projectEvidence === undefined
            ? {}
            : {
                projectEvidence: (projectId: PluginOperationScope["projectId"]) =>
                  projectEvidence(projectId, Effect.sync(isCurrent)),
              }),
          closed,
          isCurrent,
        });
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            live = false;
            if (registrations.get(key)?.registration === registration) registrations.delete(key);
          }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
        );
        if (!live || !open) return yield* new ContextRegistryError({ reason: "closed" });
        if (registrations.get(key)?.holds())
          return yield* new ContextRegistryError({ reason: "duplicate" });
        registrations.set(key, { registration, holds });
      }),
    });
  }),
);
