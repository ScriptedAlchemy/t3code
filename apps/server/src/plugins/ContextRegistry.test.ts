import { describe, expect, it } from "effect-rstest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
  type FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import type {
  FeatureContextDeclaration,
  FeatureContextImplementation,
  FeatureContextItem,
} from "@t3tools/plugin-api/feature-context";
import type { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import effectPackageJson from "effect/package.json" with { type: "json" };

import {
  ContextRegistry,
  ContextRegistryError,
  layer,
  type ContextRegistrationInput,
} from "./ContextRegistry.ts";

const pluginA = "example/alpha";
const pluginB = "example/beta";
const pluginM = "example/mid";
const pluginZ = "example/zeta";
const contextLocalId = "notes";

const operationScope = (suffix: string): PluginOperationScope => ({
  environmentId: EnvironmentId.make(`environment:${suffix}`),
  projectId: ProjectId.make(`project:${suffix}`),
  threadId: ThreadId.make(`thread:${suffix}`),
});

const contextDeclaration = (
  localId: string,
  patch: Partial<Omit<FeatureContextDeclaration, "localId">> = {},
): FeatureContextDeclaration => ({
  localId,
  version: 1,
  order: 0,
  policy: "optional",
  maxTokens: 1024,
  phases: ["start"],
  ...patch,
});

function contextRelease(
  pluginId: string,
  releaseId: string,
  contexts: readonly [FeatureContextDeclaration, ...Array<FeatureContextDeclaration>],
  format: 25 | 26 | 29 = 25,
): FeaturePluginRelease {
  return {
    format,
    pluginId,
    releaseId,
    hostApiVersion: FEATURE_PLUGIN_API_VERSION,
    effectVersion: effectPackageJson.version,
    reactVersion: "19.2.4",
    operations: [],
    contributions: [],
    artifacts: {
      node: {
        entry: `https://plugins.example.test/${pluginId}/${releaseId}/node/mf-manifest.json`,
        expose: "./feature",
      },
    },
    contexts,
  };
}

function selection(
  entries: ReadonlyArray<{ readonly enabled: boolean; readonly release: FeaturePluginRelease }>,
): FeaturePluginSelection {
  return { format: 1, plugins: entries.map((entry) => ({ ...entry })) };
}

const enabledSelection = (releases: ReadonlyArray<FeaturePluginRelease>): FeaturePluginSelection =>
  selection(releases.map((release) => ({ enabled: true, release })));

const implementationFor = (
  declaration: FeatureContextDeclaration,
): FeatureContextImplementation => ({
  declaration,
  collect: () => Effect.succeed<ReadonlyArray<FeatureContextItem>>([]),
  revalidate: () => Effect.succeed(true),
});

// The registry never invokes the operation handler; a minimal cast is enough.
const invocationStub = (() => ({})) as unknown as ContextRegistrationInput["invocation"];

interface InputOptions {
  readonly releaseId?: string;
  readonly generation?: string;
  readonly isCurrent?: () => boolean;
  readonly evidence?: NonNullable<ContextRegistrationInput["evidence"]>;
}

function registrationInput(
  pluginId: string,
  localId: string,
  options: InputOptions = {},
): ContextRegistrationInput {
  const declaration = contextDeclaration(localId);
  return {
    pluginId,
    releaseId: options.releaseId ?? "context-v1",
    declaration,
    generation: options.generation ?? `generation:${pluginId}:${localId}`,
    implementation: implementationFor(declaration),
    invocation: invocationStub,
    isCurrent: options.isCurrent ?? (() => true),
    ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
  };
}

interface RegistryHarness {
  readonly registry: ContextRegistry["Service"];
  readonly root: Scope.Closeable;
}

const makeRegistry = (): Effect.Effect<RegistryHarness, never, Scope.Scope> =>
  Effect.gen(function* () {
    const root = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(root, Exit.void));
    const context = yield* Layer.build(layer).pipe(Scope.provide(root));
    const registry = Context.get(context, ContextRegistry);
    return { registry, root };
  });

const makeScope = (): Effect.Effect<Scope.Closeable, never, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    return scope;
  });

const register = (
  registry: ContextRegistry["Service"],
  scope: Scope.Closeable,
  input: ContextRegistrationInput,
) => registry.register(input).pipe(Scope.provide(scope));

describe("ContextRegistry declarations", () => {
  it.effect("exposes only enabled declarations sorted by order, pluginId and localId, frozen", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const alphaZ = contextDeclaration("zeta-context", { order: 5 });
      const alphaA = contextDeclaration("alpha-context", { order: 5 });
      const midM = contextDeclaration("mid-context", { order: 5 });
      const zetaB = contextDeclaration("beta-context", { order: 10 });
      const hidden = contextDeclaration("hidden-context", { order: 1 });
      const selected = selection([
        { enabled: true, release: contextRelease(pluginZ, "zeta-v1", [zetaB]) },
        {
          enabled: false,
          release: contextRelease(pluginB, "beta-v1", [hidden]),
        },
        {
          enabled: true,
          release: contextRelease(pluginA, "alpha-v1", [alphaZ, alphaA]),
        },
        { enabled: true, release: contextRelease(pluginM, "mid-v1", [midM]) },
      ]);

      yield* registry.configure(selected);
      const declarations = registry.declarations();

      expect(declarations.map((entry) => `${entry.pluginId}/${entry.declaration.localId}`)).toEqual(
        [
          `${pluginA}/alpha-context`,
          `${pluginA}/zeta-context`,
          `${pluginM}/mid-context`,
          `${pluginZ}/beta-context`,
        ],
      );
      expect(declarations).toHaveLength(4);
      expect(declarations.some((entry) => entry.declaration.localId === "hidden-context")).toBe(
        false,
      );
      expect(Object.isFrozen(declarations)).toBe(true);
      for (const entry of declarations) {
        expect(Object.isFrozen(entry)).toBe(true);
      }
    }),
  );

  it.effect("replaces the declared set on reconfiguration", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      yield* registry.configure(
        enabledSelection([
          contextRelease(pluginA, "alpha-v1", [contextDeclaration("first")]),
          contextRelease(pluginZ, "zeta-v1", [contextDeclaration("last")]),
        ]),
      );
      expect(registry.declarations().map((entry) => entry.declaration.localId)).toEqual([
        "first",
        "last",
      ]);

      yield* registry.configure(
        enabledSelection([contextRelease(pluginA, "alpha-v2", [contextDeclaration("second")])]),
      );
      expect(
        registry.declarations().map((entry) => `${entry.releaseId}:${entry.declaration.localId}`),
      ).toEqual(["alpha-v2:second"]);

      yield* registry.configure(selection([]));
      expect(registry.declarations()).toEqual([]);
    }),
  );
});

describe("ContextRegistry readiness", () => {
  it.effect("keeps ready pending until finish and then completes", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const fiber = yield* Effect.forkChild(registry.ready);
      yield* Effect.yieldNow;

      expect(fiber.pollUnsafe()).toBeUndefined();

      yield* registry.finish;
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isSuccess(exit)).toBe(true);
    }),
  );
});

describe("ContextRegistry registration ownership", () => {
  it.effect("fails duplicate while the first registration holds, including across releases", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      yield* registry.configure(
        enabledSelection([
          contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]),
          contextRelease(pluginA, "context-v2", [contextDeclaration(contextLocalId)]),
        ]),
      );

      const firstScope = yield* makeScope();
      yield* register(
        registry,
        firstScope,
        registrationInput(pluginA, contextLocalId, {
          releaseId: "context-v1",
          generation: "generation:v1",
        }),
      );
      const first = registry.get(pluginA, contextLocalId);
      expect(first).toBeDefined();
      expect(first?.generation).toBe("generation:v1");
      expect(first?.isCurrent()).toBe(true);

      const sameReleaseScope = yield* makeScope();
      const sameReleaseError = yield* register(
        registry,
        sameReleaseScope,
        registrationInput(pluginA, contextLocalId, {
          releaseId: "context-v1",
          generation: "generation:v1-other",
        }),
      ).pipe(Effect.flip);
      expect(sameReleaseError).toBeInstanceOf(ContextRegistryError);
      expect(sameReleaseError).toMatchObject({ reason: "duplicate" });

      const otherReleaseScope = yield* makeScope();
      const otherReleaseError = yield* register(
        registry,
        otherReleaseScope,
        registrationInput(pluginA, contextLocalId, {
          releaseId: "context-v2",
          generation: "generation:v2",
        }),
      ).pipe(Effect.flip);
      expect(otherReleaseError).toBeInstanceOf(ContextRegistryError);
      expect(otherReleaseError).toMatchObject({ reason: "duplicate" });

      // The original holder remains the visible registration.
      expect(registry.get(pluginA, contextLocalId)?.generation).toBe("generation:v1");
    }),
  );

  it.effect(
    "removes a registration when its scope closes, completes closed, and allows replacement",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        yield* registry.configure(
          enabledSelection([
            contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]),
          ]),
        );

        const firstScope = yield* makeScope();
        yield* register(
          registry,
          firstScope,
          registrationInput(pluginA, contextLocalId, { generation: "generation:first" }),
        );
        const first = registry.get(pluginA, contextLocalId);
        expect(first).toBeDefined();

        yield* Scope.close(firstScope, Exit.void);

        expect(registry.get(pluginA, contextLocalId)).toBeUndefined();
        expect(yield* Deferred.isDone(first!.closed)).toBe(true);

        const secondScope = yield* makeScope();
        yield* register(
          registry,
          secondScope,
          registrationInput(pluginA, contextLocalId, { generation: "generation:second" }),
        );
        expect(registry.get(pluginA, contextLocalId)?.generation).toBe("generation:second");
        expect(yield* Deferred.isDone(first!.closed)).toBe(true);
      }),
  );

  it.effect("rejects registration into an already-closed scope with closed", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      yield* registry.configure(
        enabledSelection([
          contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]),
        ]),
      );
      const closedScope = yield* Scope.make();
      yield* Scope.close(closedScope, Exit.void);

      const error = yield* register(
        registry,
        closedScope,
        registrationInput(pluginA, contextLocalId),
      ).pipe(Effect.flip);
      expect(error).toBeInstanceOf(ContextRegistryError);
      expect(error).toMatchObject({ reason: "closed" });
    }),
  );

  it.effect(
    "closes live registrations when the registry scope closes and rejects later registration",
    () =>
      Effect.gen(function* () {
        const { registry, root } = yield* makeRegistry();
        yield* registry.configure(
          enabledSelection([
            contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]),
          ]),
        );

        const liveScope = yield* makeScope();
        yield* register(
          registry,
          liveScope,
          registrationInput(pluginA, contextLocalId, { generation: "generation:live" }),
        );
        const live = registry.get(pluginA, contextLocalId);
        expect(live).toBeDefined();

        yield* Scope.close(root, Exit.void);

        expect(yield* Deferred.isDone(live!.closed)).toBe(true);

        const laterScope = yield* Scope.make();
        const error = yield* register(
          registry,
          laterScope,
          registrationInput(pluginA, contextLocalId, { generation: "generation:later" }),
        ).pipe(Effect.flip);
        expect(error).toBeInstanceOf(ContextRegistryError);
        expect(error).toMatchObject({ reason: "closed" });
        yield* Scope.close(laterScope, Exit.void);
      }),
  );
});

describe("ContextRegistry visibility and generations", () => {
  it.effect("hides a stale generation and lets a non-holding registration be replaced", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      yield* registry.configure(
        enabledSelection([
          contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]),
        ]),
      );

      let current = true;
      const firstScope = yield* makeScope();
      yield* register(
        registry,
        firstScope,
        registrationInput(pluginA, contextLocalId, {
          generation: "generation:stale",
          isCurrent: () => current,
        }),
      );
      const first = registry.get(pluginA, contextLocalId);
      expect(first?.generation).toBe("generation:stale");
      expect(first?.isCurrent()).toBe(true);

      current = false;
      expect(first?.isCurrent()).toBe(false);
      expect(registry.get(pluginA, contextLocalId)).toBeUndefined();

      const replacementScope = yield* makeScope();
      yield* register(
        registry,
        replacementScope,
        registrationInput(pluginA, contextLocalId, { generation: "generation:fresh" }),
      );
      expect(registry.get(pluginA, contextLocalId)?.generation).toBe("generation:fresh");

      // Closing the stale scope must not evict the replacement holder.
      yield* Scope.close(firstScope, Exit.void);
      expect(registry.get(pluginA, contextLocalId)?.generation).toBe("generation:fresh");
    }),
  );

  it.effect("hides registrations after disabling the plugin or switching its release", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const releaseV1 = contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]);
      yield* registry.configure(enabledSelection([releaseV1]));

      const scope = yield* makeScope();
      yield* register(
        registry,
        scope,
        registrationInput(pluginA, contextLocalId, { releaseId: "context-v1" }),
      );
      expect(registry.get(pluginA, contextLocalId)).toBeDefined();

      yield* registry.configure(selection([{ enabled: false, release: releaseV1 }]));
      expect(registry.get(pluginA, contextLocalId)).toBeUndefined();

      yield* registry.configure(enabledSelection([releaseV1]));
      expect(registry.get(pluginA, contextLocalId)).toBeDefined();

      const releaseV2 = contextRelease(pluginA, "context-v2", [contextDeclaration(contextLocalId)]);
      yield* registry.configure(enabledSelection([releaseV2]));
      expect(registry.get(pluginA, contextLocalId)).toBeUndefined();

      // Restoring the original release declares the same declared key again.
      yield* registry.configure(enabledSelection([releaseV1]));
      expect(registry.get(pluginA, contextLocalId)).toBeDefined();
    }),
  );
});

describe("ContextRegistry evidence", () => {
  it.effect("passes a copied operation scope and an isCurrent effect that tracks liveness", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      yield* registry.configure(
        enabledSelection([
          contextRelease(pluginA, "context-v1", [contextDeclaration(contextLocalId)]),
        ]),
      );

      const scopeA = operationScope("evidence-a");
      const recorded: Array<{
        readonly scope: PluginOperationScope;
        readonly isCurrent: Effect.Effect<boolean>;
      }> = [];
      const evidence: NonNullable<ContextRegistrationInput["evidence"]> = (opScope, isCurrent) => {
        recorded.push({ scope: opScope, isCurrent });
        return {} as unknown as FeatureEvidence["Service"];
      };

      const registrationScope = yield* makeScope();
      yield* register(
        registry,
        registrationScope,
        registrationInput(pluginA, contextLocalId, { evidence }),
      );
      const registration = registry.get(pluginA, contextLocalId);
      expect(registration?.evidence).toBeTypeOf("function");

      registration?.evidence?.(scopeA);
      expect(recorded).toHaveLength(1);
      const call = recorded[0]!;
      expect(call.scope).toEqual(scopeA);
      expect(call.scope).not.toBe(scopeA);
      expect(Object.isFrozen(call.scope)).toBe(true);
      expect(yield* call.isCurrent).toBe(true);

      yield* Scope.close(registrationScope, Exit.void);
      expect(yield* call.isCurrent).toBe(false);
      expect(yield* Deferred.isDone(registration!.closed)).toBe(true);
    }),
  );

  it.effect(
    "keeps distinct operation scopes separate and invalidates isCurrent on reconfiguration",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        const releaseV1 = contextRelease(pluginA, "context-v1", [
          contextDeclaration(contextLocalId),
        ]);
        yield* registry.configure(enabledSelection([releaseV1]));

        const scopeA = operationScope("evidence-two-a");
        const scopeB = operationScope("evidence-two-b");
        const recorded: Array<{
          readonly scope: PluginOperationScope;
          readonly isCurrent: Effect.Effect<boolean>;
        }> = [];
        const evidence: NonNullable<ContextRegistrationInput["evidence"]> = (
          opScope,
          isCurrent,
        ) => {
          recorded.push({ scope: opScope, isCurrent });
          return {} as unknown as FeatureEvidence["Service"];
        };

        const registrationScope = yield* makeScope();
        yield* register(
          registry,
          registrationScope,
          registrationInput(pluginA, contextLocalId, { evidence }),
        );
        const registration = registry.get(pluginA, contextLocalId);

        registration?.evidence?.(scopeA);
        registration?.evidence?.(scopeB);

        expect(recorded).toHaveLength(2);
        const firstCall = recorded[0]!;
        const secondCall = recorded[1]!;
        expect(firstCall.scope).toEqual(scopeA);
        expect(secondCall.scope).toEqual(scopeB);
        expect(firstCall.scope).not.toBe(scopeB);
        expect(secondCall.scope).not.toBe(scopeA);
        expect(firstCall.scope).not.toBe(secondCall.scope);
        expect(yield* firstCall.isCurrent).toBe(true);
        expect(yield* secondCall.isCurrent).toBe(true);

        yield* registry.configure(selection([{ enabled: false, release: releaseV1 }]));
        expect(yield* firstCall.isCurrent).toBe(false);
        expect(yield* secondCall.isCurrent).toBe(false);
      }),
  );
});
