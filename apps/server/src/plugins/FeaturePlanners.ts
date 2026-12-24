import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  featureServiceKey,
} from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import { bindFeatureServices, type ServiceProvider } from "./FeatureServiceBindings.ts";

type Target = { readonly projectId: ProjectId } & (
  | {
      readonly id:
        | "t3/project-memory-plan"
        | "t3/project-memory-search"
        | "t3/conversation-summary-retrieval";
    }
  | { readonly id: "t3/conversation-summary-plan"; readonly threadId: ThreadId }
);
type Plan = Target & { readonly input: unknown };
type Selected = { readonly pluginId: string };
type Invoke = (input: unknown) => Effect.Effect<unknown, FeatureServiceError>;

interface Published {
  readonly environmentId: EnvironmentId;
  readonly activations: ReadonlyMap<string, ServiceProvider>;
}

export class FeaturePlanners extends Context.Service<
  FeaturePlanners,
  {
    readonly publish: (features: Published) => Effect.Effect<void, never, Scope.Scope>;
    readonly invoke: (request: Plan & Selected) => Effect.Effect<unknown, FeatureServiceError>;
    /**
     * Pins one activation for a request that needs several calls. Undefined means the running
     * release does not declare the service.
     */
    readonly bind: (
      target: Target & Selected,
    ) => Effect.Effect<Invoke | undefined, FeatureServiceError>;
  }
>()("t3/plugins/FeaturePlanners") {}

const unavailable = () => new FeatureServiceError({ reason: "unavailable" });
const consumer = "t3/host-planning";

// The scheduler and memory services are built before plugin activation. Resolve the selected
// service per call so a late start works and a stopped release cannot answer a later request.
export const layer = Layer.sync(FeaturePlanners, () => {
  let published: Published | undefined;
  const publish = Effect.fn("FeaturePlanners.publish")(function* (features: Published) {
    published = features;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (published === features) published = undefined;
      }),
    );
  });
  const bind = Effect.fn("FeaturePlanners.bind")(function* (request: Target & Selected) {
    const active = published;
    if (!active) return yield* unavailable();
    const { environmentId, activations } = active;
    const { pluginId, id, projectId } = request;
    const provider = activations.get(pluginId);
    if (!provider) return yield* unavailable();
    const scope =
      "threadId" in request
        ? { type: "thread" as const, environmentId, projectId, threadId: request.threadId }
        : { type: "project" as const, environmentId, projectId };
    const token = { id, version: "1", scope: scope.type, target: "node" as const };
    if (![...provider.services.values()].some(({ definition }) => definition.id === id))
      return undefined;
    const matches = [...provider.services].filter(
      ([, service]) => featureServiceKey(service.definition) === featureServiceKey(token),
    );
    if (matches.length !== 1) return yield* new FeatureServiceError({ reason: "incompatible" });
    const [localId] = matches[0]!;
    const bindings = bindFeatureServices({
      pluginId: consumer,
      environmentId,
      activations,
      isCurrent: () => published === active,
      bindings: [
        {
          localId,
          token,
          required: true,
          matches: [pluginId],
          cyclic: false,
          provider: { pluginId, localId },
        },
      ],
    });
    const service = yield* bindings.resolve(localId, token);
    if (service.status !== "bound") return yield* unavailable();
    return (input: unknown) =>
      service.invoke(input).pipe(
        Effect.provideService(FeatureServiceInvocation, {
          scope,
          pluginId: consumer,
          consumerPluginId: consumer,
          principal: { sessionId: consumer },
        }),
        Effect.scoped,
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(unavailable()) }),
      );
  });
  const invoke = Effect.fn("FeaturePlanners.invoke")(function* (request: Plan & Selected) {
    const call = yield* bind(request);
    if (!call) return yield* new FeatureServiceError({ reason: "incompatible" });
    return yield* call(request.input);
  });
  return FeaturePlanners.of({ publish, invoke, bind });
});

export const selected = Effect.fn("FeaturePlanners.selected")(function* (
  pluginId: string | undefined,
) {
  const id = pluginId?.trim();
  if (!id) return undefined;
  const service = yield* Effect.serviceOption(FeaturePlanners);
  return (input: Plan) =>
    Option.isSome(service)
      ? service.value.invoke({ ...input, pluginId: id })
      : Effect.fail(unavailable());
});

export const selectedBinding = Effect.fn("FeaturePlanners.selectedBinding")(function* (
  pluginId: string | undefined,
) {
  const id = pluginId?.trim();
  if (!id) return undefined;
  const service = yield* Effect.serviceOption(FeaturePlanners);
  return (target: Target) =>
    Option.isSome(service)
      ? service.value.bind({ ...target, pluginId: id })
      : Effect.fail(unavailable());
});
