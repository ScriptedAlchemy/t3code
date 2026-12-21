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
  readonly matches: ReadonlyArray<string>;
  readonly cyclic: boolean;
  readonly provider?: { readonly pluginId: string; readonly localId: string };
}

export interface FeatureDependencyPlan {
  readonly order: ReadonlyArray<string>;
  readonly plugins: ReadonlyArray<{
    readonly pluginId: string;
    readonly unavailable?: FeatureDependencyUnavailableReason;
    readonly services: ReadonlyArray<PlannedFeatureService>;
  }>;
}

export type FeatureDependencyUnavailableReason =
  | "definition-unavailable"
  | "dependency-cycle"
  | `ambiguous-service:${string}`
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

  type Binding = Omit<PlannedFeatureService, "cyclic">;
  const bindings = new Map<string, Binding[]>();
  for (const definition of ordered) {
    const services: Binding[] = [];
    const resolve = (dependency: FeatureServiceDependency, required: boolean) => {
      if (dependency.token.target !== target) return;
      const matches = (providers.get(featureServiceKey(dependency.token)) ?? []).filter(
        ({ pluginId }) => dependency.providers.includes(pluginId),
      );
      services.push({
        localId: dependency.localId,
        token: Object.freeze({ ...dependency.token }),
        required,
        matches: Object.freeze(matches.map(({ pluginId }) => pluginId)),
        ...(matches.length === 1 ? { provider: matches[0]! } : {}),
      });
    };
    for (const dependency of definition.requiredServices ?? []) resolve(dependency, true);
    for (const dependency of definition.optionalServices ?? []) resolve(dependency, false);
    bindings.set(
      definition.pluginId,
      services.sort((a, b) => compareText(a.localId, b.localId)),
    );
  }

  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const cycles = new Map<string, Set<string>>();
  const visit = (pluginId: string) => {
    if (!available.has(pluginId) || indices.has(pluginId)) return;
    const index = indices.size;
    indices.set(pluginId, index);
    low.set(pluginId, index);
    stack.push(pluginId);
    active.add(pluginId);
    const dependencies = bindings
      .get(pluginId)!
      .flatMap(({ provider }) => (provider === undefined ? [] : [provider.pluginId]));
    for (const dependency of dependencies) {
      if (!indices.has(dependency)) {
        visit(dependency);
        low.set(pluginId, Math.min(low.get(pluginId)!, low.get(dependency)!));
      } else if (active.has(dependency)) {
        low.set(pluginId, Math.min(low.get(pluginId)!, indices.get(dependency)!));
      }
    }
    if (low.get(pluginId) !== index) return;
    const component = new Set<string>();
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      component.add(member);
    } while (member !== pluginId);
    if (component.size > 1 || dependencies.includes(pluginId))
      for (const member of component) cycles.set(member, component);
  };
  for (const definition of ordered) visit(definition.pluginId);

  for (const [pluginId, services] of bindings) {
    if (!available.has(pluginId)) continue;
    const ambiguous = services.find(({ matches }) => matches.length > 1);
    if (ambiguous) unavailable.set(pluginId, `ambiguous-service:${ambiguous.localId}`);
    else if (cycles.has(pluginId)) unavailable.set(pluginId, "dependency-cycle");
    else {
      const missing = services.find(({ required, provider }) => required && !provider);
      if (missing) unavailable.set(pluginId, `missing-service:${missing.localId}`);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [pluginId, services] of bindings) {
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
        .every(({ provider }) => provider === undefined || !remaining.has(provider.pluginId)),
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
          services: Object.freeze(
            bindings.get(pluginId)!.map(({ provider, ...binding }) =>
              Object.freeze({
                ...binding,
                cyclic:
                  provider !== undefined && cycles.get(pluginId)?.has(provider.pluginId) === true,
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
