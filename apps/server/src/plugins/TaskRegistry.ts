import {
  FeatureTaskDeclaration,
  type FeatureTaskHandler,
} from "@t3tools/plugin-api/feature-domain";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import type { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import type { FeatureServices } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import {
  matchesPluginTask,
  type PluginTaskEligibility,
  type PluginTaskRequest,
} from "../orchestration-v2/EffectOutbox.ts";
import type { ProjectStorageBinding } from "./FeatureProjectStorageStore.ts";
import type { PinnedDomainRegistration } from "./DomainRegistry.ts";

interface PinnedTaskRegistration extends PluginTaskEligibility {
  readonly domain: PinnedDomainRegistration;
  readonly services?: FeatureServices["Service"];
  readonly evidence?: (
    scope: PluginOperationScope,
    isCurrent: Effect.Effect<boolean>,
  ) => FeatureEvidence["Service"];
  readonly projectStorage?: ProjectStorageBinding;
  readonly handler: FeatureTaskHandler;
  readonly decodePayload: (payload: unknown) => Effect.Effect<unknown, Schema.SchemaError>;
  readonly isCurrent: () => boolean;
}

export class TaskRegistryError extends Schema.TaggedError<
  TaskRegistryError,
  { readonly brand: unique symbol }
>()("TaskRegistryError", {
  reason: Schema.Literals(["duplicate", "closed"]),
}) {}

export class TaskRegistry extends Context.Service<
  TaskRegistry,
  {
    readonly available: () => ReadonlyArray<PluginTaskEligibility>;
    readonly get: (
      request: PluginTaskRequest,
      generation: string,
    ) => PinnedTaskRegistration | undefined;
    readonly register: (
      domain: PinnedDomainRegistration,
      services?: FeatureServices["Service"],
      evidence?: PinnedTaskRegistration["evidence"],
      projectStorage?: ProjectStorageBinding,
    ) => Effect.Effect<void, TaskRegistryError>;
    readonly awaitAvailable: Effect.Effect<void>;
    readonly notifyAvailable: Effect.Effect<void>;
  }
>()("t3/plugins/TaskRegistry") {}

const keyOf = (pluginId: string, domainId: string) => `${pluginId}\0${domainId}`;
const decodePolicy = Schema.decodeUnknownSync(FeatureTaskDeclaration);
const compilePayload = (handler: FeatureTaskHandler) => Schema.decodeEffect(handler.payload);

const make = Effect.gen(function* () {
  const changes = yield* Queue.dropping<void>(64);
  const registrations = new Map<string, ReadonlyArray<PinnedTaskRegistration>>();
  const notifyAvailable = Queue.offer(changes, undefined).pipe(Effect.asVoid);

  return TaskRegistry.of({
    available: () =>
      [...registrations.values()].flatMap((tasks) =>
        tasks
          .filter((task) => task.isCurrent())
          .map(({ pluginId, domainId, stateVersion, generation, policy, domain }) => ({
            pluginId,
            domainId,
            stateVersion,
            minimumStateVersion:
              domain.domain.declaration.migrations?.[0]?.fromVersion ?? stateVersion,
            generation,
            policy,
          })),
      ),
    get: (request, generation) =>
      registrations
        .get(keyOf(request.pluginId, request.domainId))
        ?.find(
          (task) =>
            task.generation === generation && task.isCurrent() && matchesPluginTask(request, task),
        ),
    register: Effect.fn("TaskRegistry.register")(
      function* (domain, services, evidence, projectStorage) {
        const key = keyOf(domain.pluginId, domain.domain.declaration.localId);
        let live = true;
        const tasks: ReadonlyArray<PinnedTaskRegistration> = Object.freeze(
          domain.domain.tasks.map((handler) =>
            Object.freeze({
              pluginId: domain.pluginId,
              domainId: domain.domain.declaration.localId,
              stateVersion: domain.domain.declaration.stateVersion,
              generation: domain.generation,
              policy: Object.freeze(decodePolicy(handler)),
              domain,
              ...(services === undefined ? {} : { services }),
              ...(evidence === undefined ? {} : { evidence }),
              ...(projectStorage === undefined ? {} : { projectStorage }),
              handler: Object.freeze({ ...handler }),
              decodePayload: compilePayload(handler),
              isCurrent: () => live && domain.isCurrent() && registrations.get(key) === tasks,
            }),
          ),
        );
        yield* Scope.addFinalizer(
          domain.scope,
          Effect.gen(function* () {
            live = false;
            if (registrations.get(key) === tasks) registrations.delete(key);
            yield* notifyAvailable;
          }),
        );
        yield* Effect.suspend(() => {
          if (!live) return Effect.fail(new TaskRegistryError({ reason: "closed" }));
          if (registrations.has(key))
            return Effect.fail(new TaskRegistryError({ reason: "duplicate" }));
          registrations.set(key, tasks);
          return notifyAvailable;
        });
      },
    ),
    awaitAvailable: Queue.take(changes),
    notifyAvailable,
  });
});

export const layer = Layer.effect(TaskRegistry, make);
