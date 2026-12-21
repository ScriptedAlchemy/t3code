import type { FeaturePluginRelease } from "./featureRelease.ts";
import {
  featureServiceKey,
  type FeatureServiceDependency,
  type FeatureServiceToken,
} from "./featureServices.ts";

export interface PlannedFeatureService {
  readonly localId: string;
  readonly token: FeatureServiceToken;
  readonly required: boolean;
  readonly provider?: { readonly pluginId: string; readonly localId: string };
}

export interface FeatureDependencyPlan {
  readonly order: ReadonlyArray<string>;
  readonly plugins: ReadonlyArray<{
    readonly pluginId: string;
    readonly unavailable?: FeatureDependencyUnavailableReason;
    readonly conflicts: ReadonlyArray<FeatureDependencyConflict>;
    readonly services: ReadonlyArray<PlannedFeatureService>;
  }>;
}

type FeatureDependencyConflict = "dependency-cycle" | `ambiguous-service:${string}`;

export type FeatureDependencyUnavailableReason =
  | "definition-unavailable"
  | FeatureDependencyConflict
  | `missing-service:${string}`
  | `unavailable-provider:${string}`;

export type FeatureDependencyDefinition = Pick<
  FeaturePluginRelease,
  "pluginId" | "providedServices" | "requiredServices" | "optionalServices"
>;

export type FeatureDependencyUnavailableKind =
  | "definition-unavailable"
  | "dependency-cycle"
  | "ambiguous-service"
  | "missing-service"
  | "unavailable-provider";

export function featureDependencyUnavailableKind(
  reason: FeatureDependencyUnavailableReason,
): FeatureDependencyUnavailableKind {
  if (reason === "definition-unavailable" || reason === "dependency-cycle") return reason;
  if (reason.startsWith("ambiguous-service:")) return "ambiguous-service";
  if (reason.startsWith("missing-service:")) return "missing-service";
  return "unavailable-provider";
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function planFeatureDependencies(
  definitions: ReadonlyArray<FeatureDependencyDefinition>,
  available: ReadonlySet<string>,
  target: FeatureServiceToken["target"] = "node",
): FeatureDependencyPlan {
  const ordered = [...definitions].sort((a, b) => compareText(a.pluginId, b.pluginId));
  const providers = new Map<
    string,
    Array<{ readonly pluginId: string; readonly localId: string }>
  >();
  const unavailable = new Map<string, FeatureDependencyUnavailableReason>();
  for (const definition of ordered) {
    if (!available.has(definition.pluginId)) {
      unavailable.set(definition.pluginId, "definition-unavailable");
      continue;
    }
    for (const service of definition.providedServices ?? []) {
      if (service.token.target !== target) continue;
      const key = featureServiceKey(service.token);
      const list = providers.get(key) ?? [];
      list.push(Object.freeze({ pluginId: definition.pluginId, localId: service.localId }));
      providers.set(key, list);
    }
  }

  const bindings = new Map<
    string,
    { services: PlannedFeatureService[]; conflicts: FeatureDependencyConflict[] }
  >();
  for (const definition of ordered) {
    const services: PlannedFeatureService[] = [];
    const conflicts: FeatureDependencyConflict[] = [];
    const resolve = (dependency: FeatureServiceDependency, required: boolean) => {
      if (dependency.token.target !== target) return;
      const matches = (providers.get(featureServiceKey(dependency.token)) ?? []).filter(
        ({ pluginId }) => dependency.providers.includes(pluginId),
      );
      if (matches.length > 1) conflicts.push(`ambiguous-service:${dependency.localId}`);
      services.push({
        localId: dependency.localId,
        token: Object.freeze({ ...dependency.token }),
        required,
        ...(matches.length === 1 ? { provider: matches[0]! } : {}),
      });
    };
    for (const dependency of definition.requiredServices ?? []) resolve(dependency, true);
    for (const dependency of definition.optionalServices ?? []) resolve(dependency, false);
    bindings.set(definition.pluginId, {
      services: services.sort((a, b) => compareText(a.localId, b.localId)),
      conflicts: conflicts.sort(compareText),
    });
  }

  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const visit = (pluginId: string) => {
    if (!available.has(pluginId) || indices.has(pluginId)) return;
    const index = indices.size;
    indices.set(pluginId, index);
    low.set(pluginId, index);
    stack.push(pluginId);
    active.add(pluginId);
    const dependencies = bindings
      .get(pluginId)!
      .services.flatMap(({ provider }) => (provider === undefined ? [] : [provider.pluginId]));
    for (const dependency of dependencies) {
      if (!indices.has(dependency)) {
        visit(dependency);
        low.set(pluginId, Math.min(low.get(pluginId)!, low.get(dependency)!));
      } else if (active.has(dependency)) {
        low.set(pluginId, Math.min(low.get(pluginId)!, indices.get(dependency)!));
      }
    }
    if (low.get(pluginId) !== index) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      component.push(member);
    } while (member !== pluginId);
    if (component.length > 1 || dependencies.includes(pluginId))
      for (const member of component) bindings.get(member)!.conflicts.push("dependency-cycle");
  };
  for (const definition of ordered) visit(definition.pluginId);

  for (const [pluginId, { services, conflicts }] of bindings) {
    if (!available.has(pluginId)) continue;
    if (conflicts[0]) unavailable.set(pluginId, conflicts[0]);
    else {
      const missing = services.find(({ required, provider }) => required && !provider);
      if (missing) unavailable.set(pluginId, `missing-service:${missing.localId}`);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pluginId, { services }] of bindings) {
      if (unavailable.has(pluginId)) continue;
      const missing = services.find(
        ({ required, provider }) => required && provider && unavailable.has(provider.pluginId),
      );
      if (missing) {
        unavailable.set(pluginId, `unavailable-provider:${missing.localId}`);
        changed = true;
      }
    }
  }

  const order: string[] = [];
  const remaining = new Set(
    ordered.filter(({ pluginId }) => !unavailable.has(pluginId)).map(({ pluginId }) => pluginId),
  );
  while (remaining.size > 0) {
    const ready = [...remaining].filter((pluginId) =>
      bindings
        .get(pluginId)!
        .services.every(
          ({ provider }) => provider === undefined || !remaining.has(provider.pluginId),
        ),
    );
    if (ready.length === 0)
      throw new Error("The validated feature dependency plan contains a cycle.");
    for (const pluginId of ready) {
      remaining.delete(pluginId);
      order.push(pluginId);
    }
  }

  return Object.freeze({
    order: Object.freeze(order),
    plugins: Object.freeze(
      ordered.map(({ pluginId }) =>
        Object.freeze({
          pluginId,
          ...(unavailable.has(pluginId) ? { unavailable: unavailable.get(pluginId)! } : {}),
          conflicts: Object.freeze(bindings.get(pluginId)!.conflicts),
          services: Object.freeze(
            bindings.get(pluginId)!.services.map(({ provider, ...binding }) =>
              Object.freeze({
                ...binding,
                ...(provider !== undefined && !unavailable.has(provider.pluginId)
                  ? { provider }
                  : {}),
              }),
            ),
          ),
        }),
      ),
    ),
  });
}
