import {
  pluginModelRoleId,
  type ModelSelection,
  type PluginModelRole,
  type PluginModelRoleDefault,
  type PluginModelRoleSeat,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerFeaturePlugin,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import {
  invalidOptionSelections,
  isCapabilityModelVisible,
  providerConstraints,
} from "./orchestrationTargets.ts";

export type ResolvedModelRoleSeat =
  | { readonly kind: "inherit" }
  | { readonly kind: "model"; readonly selection: ModelSelection }
  | { readonly kind: "unavailable"; readonly wanted: string; readonly reason: string };

export interface ResolvedModelRole {
  readonly id: string;
  readonly role: PluginModelRole;
  /** False while the role still uses the plugin's defaults. */
  readonly chosen: boolean;
  /** In the user's order, so a seat keeps its number while another one is unavailable. */
  readonly seats: ReadonlyArray<ResolvedModelRoleSeat>;
}

export interface ModelRoleEnvironment {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly capableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly settings: Pick<ServerSettings, "pluginModelRoles" | "providerModelPreferences">;
  /** Among instances that offer the same default model, the caller's own comes first. */
  readonly preferredInstanceId?: ProviderInstanceId | undefined;
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
// Omitted speed follows T3's normal inheritance and default rules.
const SPEED_OPTION_IDS = new Set(["fastMode", "serviceTier"]);

/** Completes the options from the model's current values, so a child never inherits its parent's. */
function completeOptions(
  requested: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) {
  const problems = [...invalidOptionSelections(requested, descriptors)];
  const options: ProviderOptionSelection[] = [];
  for (const descriptor of descriptors) {
    const chosen = requested.find(({ id }) => id === descriptor.id);
    if (chosen === undefined && SPEED_OPTION_IDS.has(descriptor.id)) continue;
    const value =
      chosen?.value ??
      getProviderOptionCurrentValue(descriptor) ??
      (descriptor.type === "boolean" ? false : undefined);
    if (value === undefined) problems.push(`Option ${descriptor.id} has no current value.`);
    else options.push({ id: descriptor.id, value });
  }
  return { options, problems };
}

/** The highest advertised effort up to the wanted one. */
function effortOption(
  effort: string,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const descriptor = descriptors.find(
    (candidate) =>
      candidate.type === "select" &&
      candidate.options.filter(({ id }) => EFFORTS.includes(id)).length >= 2,
  );
  if (descriptor?.type !== "select") return [];
  const value = EFFORTS.slice(0, EFFORTS.indexOf(effort) + 1).findLast((candidate) =>
    descriptor.options.some(({ id }) => id === candidate),
  );
  return value === undefined ? undefined : [{ id: descriptor.id, value }];
}

function resolveChosen(
  selection: ModelSelection,
  { providers, capableInstanceIds }: ModelRoleEnvironment,
): ResolvedModelRoleSeat {
  const unavailable = (reason: string) =>
    ({
      kind: "unavailable",
      wanted: `${selection.instanceId}/${selection.model}`,
      reason,
    }) as const;
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider === undefined) return unavailable("Provider instance is not registered.");
  const constraints = providerConstraints(provider, capableInstanceIds.has(provider.instanceId));
  if (constraints.length > 0) return unavailable(constraints.join(" "));
  const model = provider.models.find(({ slug }) => slug === selection.model);
  if (model === undefined) return unavailable("The provider does not offer this model.");
  const { options, problems } = completeOptions(
    selection.options ?? [],
    model.capabilities?.optionDescriptors ?? [],
  );
  if (problems.length > 0) return unavailable(problems.join(" "));
  return {
    kind: "model",
    selection: { instanceId: provider.instanceId, model: model.slug, options },
  };
}

function resolveDefault(
  seat: Extract<PluginModelRoleDefault, { kind: "model" }>,
  { providers, capableInstanceIds, settings, preferredInstanceId }: ModelRoleEnvironment,
): ResolvedModelRoleSeat {
  const unavailable = (reason: string) =>
    ({ kind: "unavailable", wanted: seat.model, reason }) as const;
  // A gateway can prefix a maker's model ID with a path.
  const offers = providers.flatMap((provider) =>
    provider.models
      .filter(
        ({ slug }) =>
          slug === seat.model || (!seat.model.includes("/") && slug.endsWith(`/${seat.model}`)),
      )
      .map((model) => ({ provider, model })),
  );
  if (offers.length === 0) return unavailable("No provider offers this model.");
  const usable = offers.filter(
    ({ provider, model }) =>
      providerConstraints(provider, capableInstanceIds.has(provider.instanceId)).length === 0 &&
      isCapabilityModelVisible(model, settings.providerModelPreferences?.[provider.instanceId]),
  );
  const exact = usable.filter(({ model }) => model.slug === seat.model);
  const candidates = exact.length > 0 ? exact : usable;
  if (new Set(candidates.map(({ model }) => model.slug)).size > 1)
    return unavailable("Several models match this name. Choose one in Settings.");
  const rank = ({ provider }: (typeof candidates)[number]) =>
    Number(provider.instanceId !== preferredInstanceId);
  for (const { provider, model } of candidates.toSorted((a, b) => rank(a) - rank(b))) {
    const descriptors = model.capabilities?.optionDescriptors ?? [];
    const effort = seat.effort === undefined ? [] : effortOption(seat.effort, descriptors);
    if (effort === undefined) continue;
    const { options, problems } = completeOptions(effort, descriptors);
    if (problems.length > 0) continue;
    return {
      kind: "model",
      selection: { instanceId: provider.instanceId, model: model.slug, options },
    };
  }
  return unavailable("No available provider can run this model as the plugin asks.");
}

const resolveSeat = (
  seat: PluginModelRoleSeat | PluginModelRoleDefault,
  environment: ModelRoleEnvironment,
): ResolvedModelRoleSeat =>
  seat.kind === "inherit"
    ? seat
    : "selection" in seat
      ? resolveChosen(seat.selection, environment)
      : resolveDefault(seat, environment);

/** Reads live providers and settings, so it is never a snapshot an agent has to keep up to date. */
export function resolveModelRoles(
  plugins: ReadonlyArray<Pick<ServerFeaturePlugin, "pluginId" | "available" | "modelRoles">>,
  environment: ModelRoleEnvironment,
): ReadonlyArray<ResolvedModelRole> {
  return plugins
    .filter(({ available }) => available)
    .flatMap(({ pluginId, modelRoles = [] }) =>
      modelRoles.map((role) => {
        const id = pluginModelRoleId(pluginId, role.localId);
        const chosen = Object.hasOwn(environment.settings.pluginModelRoles, id)
          ? environment.settings.pluginModelRoles[id]
          : undefined;
        return {
          id,
          role,
          chosen: chosen !== undefined,
          seats: (chosen ?? role.defaults).map((seat) => resolveSeat(seat, environment)),
        };
      }),
    );
}

export type ModelRolePick =
  | {
      readonly type: "picked";
      readonly seat: number;
      readonly target: ResolvedModelRoleSeat & { readonly kind: "inherit" | "model" };
      readonly note?: string;
    }
  | { readonly type: "refused"; readonly message: string };

/**
 * Chooses what one task runs on. A panel keeps its size, so its unavailable seat runs on the parent
 * model. A pool moves on to its next available seat. Both say so in a note.
 */
export function pickModelRoleSeat(
  { id, role, seats }: ResolvedModelRole,
  requested: number | undefined,
): ModelRolePick {
  if (requested !== undefined && requested > seats.length)
    return {
      type: "refused",
      message: `Role ${id} has ${seats.length} seat(s), not ${requested}.`,
    };
  if (requested === undefined && role.kind === "panel" && seats.length > 1)
    return {
      type: "refused",
      message: `Role ${id} is a panel of ${seats.length}. Start one task per seat, each with its own target.seat.`,
    };
  const start = (requested ?? 1) - 1;
  const wanted = seats[start]!;
  if (wanted.kind !== "unavailable") return { type: "picked", seat: start + 1, target: wanted };
  const because = `Seat ${start + 1} of ${role.title} (${wanted.wanted}) is unavailable: ${wanted.reason}`;
  if (role.kind === "pool") {
    for (const [index, seat] of seats.entries())
      if (seat.kind !== "unavailable")
        return {
          type: "picked",
          seat: index + 1,
          target: seat,
          note: `${because} Used seat ${index + 1}.`,
        };
  }
  return {
    type: "picked",
    seat: start + 1,
    target: { kind: "inherit" },
    note: `${because} Used the parent's model.`,
  };
}
