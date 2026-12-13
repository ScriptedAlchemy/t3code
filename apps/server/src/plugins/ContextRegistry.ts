import type {
  FeatureContextDeclaration,
  FeatureContextImplementation,
  FeatureContextInvocation,
  FeatureContextRequest,
} from "@t3tools/plugin-api/feature-context";
import type { PluginOperationScope } from "@t3tools/contracts";
import type { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import type { FeatureServices } from "@t3tools/plugin-api/feature-services";
import type { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

export interface ContextDeclaration {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly declaration: FeatureContextDeclaration;
}
export interface ContextRegistration extends ContextDeclaration {
  readonly generation: string;
  readonly projectStorage?: FeatureProjectStorage["Service"];
  readonly services?: FeatureServices["Service"];
  readonly implementation: FeatureContextImplementation;
  readonly invocation: (request: FeatureContextRequest) => FeatureContextInvocation["Service"];
  readonly evidenceVersion?: "1" | "2" | "3";
  readonly evidence?: (
    scope: PluginOperationScope,
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureEvidence["Service"];
  readonly closed: Deferred.Deferred<void>;
  readonly isCurrent: () => boolean;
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
    readonly get: (pluginId: string, localId: string) => ContextRegistration | undefined;
    readonly register: (
      input: Omit<ContextRegistration, "closed">,
    ) => Effect.Effect<void, ContextRegistryError, Scope.Scope>;
  }
>()("t3/plugins/ContextRegistry") {}

const keyOf = (pluginId: string, localId: string) => `${pluginId}\0${localId}`;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const layer = Layer.effect(
  ContextRegistry,
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    let declarations: ReadonlyArray<ContextDeclaration> = [];
    const registrations = new Map<string, ContextRegistration>();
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
        }),
      ),
      ready: Deferred.await(ready),
      finish: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
      declarations: () => declarations,
      get: (pluginId, localId) => {
        const current = registrations.get(keyOf(pluginId, localId));
        return current?.isCurrent() ? current : undefined;
      },
      register: Effect.fn("ContextRegistry.register")(function* (input) {
        const scope = yield* Effect.scope;
        const closed = yield* Deferred.make<void>();
        const key = keyOf(input.pluginId, input.declaration.localId);
        let live = true;
        const registration: ContextRegistration = Object.freeze({
          ...input,
          closed,
          isCurrent: () => live && input.isCurrent() && registrations.get(key) === registration,
        });
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            live = false;
            if (registrations.get(key) === registration) registrations.delete(key);
          }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
        );
        if (!live) return yield* new ContextRegistryError({ reason: "closed" });
        if (registrations.has(key)) return yield* new ContextRegistryError({ reason: "duplicate" });
        registrations.set(key, registration);
      }),
    });
  }),
);
