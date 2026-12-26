import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  pluginModelRoleId,
  type PluginModelRole,
  type PluginModelRoleDefault,
  type ServerFeaturePlugin,
} from "@t3tools/contracts/plugins";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { PluginModelRoleSeat, ServerSettings } from "@t3tools/contracts/settings";
import { copySorted } from "./Array.ts";
import { getProviderOptionCurrentValue } from "./model.ts";
import {
  invalidOptionSelections,
  isCapabilityModelVisible,
  providerConstraints,
} from "./orchestrationTargets.ts";

export const MODEL_ROLE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelRoleEffort = (typeof MODEL_ROLE_EFFORTS)[number];
const EFFORTS: ReadonlyArray<string> = MODEL_ROLE_EFFORTS;

/** Why a seat can't run as asked, for clients that word the reason themselves. */
export type ModelRoleSeatProblem =
  | "provider-missing"
  | "provider-off"
  | "provider-not-installed"
  | "provider-signed-out"
  | "provider-failing"
  | "model-missing"
  | "options-changed"
  | "excluded"
  | "no-other-maker"
  | "default-not-offered"
  | "default-not-usable";

/** Set on a seat that T3 fills from the live models, with the effort it was asked for. */
interface AutomaticSeat {
  readonly auto?: { readonly effort?: ModelRoleEffort };
}

export type ResolvedModelRoleSeat =
  | { readonly kind: "inherit" }
  | (AutomaticSeat & {
      readonly kind: "model";
      readonly selection: ModelSelection;
      /** Set when this is not where the user's choice said to run it. */
      readonly note?: string;
      /** Set with `note`. */
      readonly problem?: ModelRoleSeatProblem;
    })
  | (AutomaticSeat & {
      readonly kind: "unavailable";
      readonly wanted: string;
      readonly reason: string;
      readonly problem: ModelRoleSeatProblem;
    });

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
  readonly settings: Pick<
    ServerSettings,
    "pluginModelRoles" | "pluginModelExclusions" | "providerModelPreferences" | "favorites"
  >;
  /** The caller's model. Its instance comes first among equals, and `auto` starts from it. */
  readonly parentSelection?: Pick<ModelSelection, "instanceId" | "model"> | undefined;
}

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

/** The highest advertised effort up to the wanted one, or else the lowest one above it. */
export function effortOption(
  effort: ModelRoleEffort,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> {
  const descriptor = descriptors.find(
    (candidate) =>
      candidate.type === "select" &&
      candidate.options.filter(({ id }) => EFFORTS.includes(id)).length >= 2,
  );
  if (descriptor?.type !== "select") return [];
  const offered = EFFORTS.filter((level) => descriptor.options.some(({ id }) => id === level));
  const value =
    offered.findLast((level) => EFFORTS.indexOf(level) <= EFFORTS.indexOf(effort)) ?? offered[0]!;
  return [{ id: descriptor.id, value }];
}

interface Offer {
  readonly provider: ServerProvider;
  readonly model: ServerProviderModel;
}

const DEFAULT_OFFER_LIMIT = 8;

/** A gateway can prefix a maker's model ID with a path. */
const sameModel = (slug: string, wanted: string) =>
  slug === wanted ||
  slug.slice(slug.lastIndexOf("/") + 1) === wanted.slice(wanted.lastIndexOf("/") + 1);

/** The leading word of a model ID, such as `claude` or `gpt`. New makers need no list here. */
const makerOf = (slug: string) =>
  /^[a-z]+/.exec(slug.slice(slug.lastIndexOf("/") + 1).toLowerCase())?.[0] ?? slug.toLowerCase();

/** The "never use" entry that rules a model out. */
export function modelExclusion(
  entries: ReadonlyArray<string>,
  instanceId: string,
  model: Pick<ServerProviderModel, "slug" | "name">,
): string | undefined {
  const id = `${instanceId}/${model.slug}`.toLowerCase();
  const name = model.name.toLowerCase();
  return entries.find((entry) => {
    const part = entry.toLowerCase();
    return id.includes(part) || name.includes(part);
  });
}

/** The one thing to fix first. A provider that is off also reports what follows from being off. */
function providerProblem(provider: ServerProvider): {
  readonly problem: ModelRoleSeatProblem;
  readonly reason: string;
} {
  if (!provider.enabled) return { problem: "provider-off", reason: "Its provider is turned off." };
  if (!provider.installed)
    return { problem: "provider-not-installed", reason: "Its provider is not installed." };
  if (provider.auth.status === "unauthenticated")
    return { problem: "provider-signed-out", reason: "Its provider is signed out." };
  return {
    problem: "provider-failing",
    reason: provider.message ?? provider.unavailableReason ?? "Its provider is not working.",
  };
}

/** What the plugin's roles can run on right now, across every provider the user has. */
function liveOffers(pluginId: string, environment: ModelRoleEnvironment) {
  const { providers, capableInstanceIds, settings } = environment;
  const saved = settings.pluginModelExclusions;
  const exclusions = Object.hasOwn(saved, pluginId) ? (saved[pluginId] ?? []) : [];
  const exclusionOf = ({ provider, model }: Offer) =>
    modelExclusion(exclusions, provider.instanceId, model);
  const runnable = providers.filter(
    (provider) =>
      providerConstraints(provider, capableInstanceIds.has(provider.instanceId)).length === 0,
  );
  const usable = runnable
    .flatMap((provider) => provider.models.map((model): Offer => ({ provider, model })))
    .filter((offer) => exclusionOf(offer) === undefined);
  return { usable, exclusionOf };
}
type LiveOffers = ReturnType<typeof liveOffers>;

const isVisible = ({ provider, model }: Offer, settings: ModelRoleEnvironment["settings"]) =>
  isCapabilityModelVisible(model, settings.providerModelPreferences?.[provider.instanceId]);

function select(
  { provider, model }: Offer,
  requested: ReadonlyArray<ProviderOptionSelection>,
): { readonly selection: ModelSelection } | { readonly problems: ReadonlyArray<string> } {
  const { options, problems } = completeOptions(
    requested,
    model.capabilities?.optionDescriptors ?? [],
  );
  return problems.length > 0
    ? { problems }
    : { selection: { instanceId: provider.instanceId, model: model.slug, options } };
}

const withEffort = (offer: Offer, effort: ModelRoleEffort | undefined) =>
  select(
    offer,
    effort === undefined
      ? []
      : effortOption(effort, offer.model.capabilities?.optionDescriptors ?? []),
  );

function resolveChosen(
  chosen: ModelSelection,
  { usable, exclusionOf }: LiveOffers,
  { providers, capableInstanceIds }: ModelRoleEnvironment,
): ResolvedModelRoleSeat {
  const wanted = `${chosen.instanceId}/${chosen.model}`;
  const provider = providers.find(({ instanceId }) => instanceId === chosen.instanceId);
  const model = provider?.models.find(({ slug }) => slug === chosen.model);
  const blocked =
    provider === undefined
      ? { problem: "provider-missing" as const, reason: "Its provider is gone." }
      : providerConstraints(provider, capableInstanceIds.has(provider.instanceId)).length > 0
        ? providerProblem(provider)
        : model === undefined
          ? {
              problem: "model-missing" as const,
              reason: "Its provider no longer offers this model.",
            }
          : undefined;
  const problem = blocked?.problem ?? "options-changed";
  let reason = blocked?.reason;
  if (reason === undefined && provider !== undefined && model !== undefined) {
    const exclusion = exclusionOf({ provider, model });
    // The user ruled this model out, so another provider's copy is no substitute.
    if (exclusion !== undefined)
      return {
        kind: "unavailable",
        wanted,
        reason: `You excluded "${exclusion}".`,
        problem: "excluded",
      };
    const result = select({ provider, model }, chosen.options ?? []);
    if ("selection" in result) return { kind: "model", selection: result.selection };
    reason = result.problems.join(" ");
  }
  const wantedOptions = chosen.options ?? [];
  const effort = wantedOptions.flatMap(({ value }) =>
    MODEL_ROLE_EFFORTS.filter((level) => level === value),
  )[0];
  const elsewhere = usable
    .filter(
      (offer) =>
        offer.provider.instanceId !== chosen.instanceId &&
        sameModel(offer.model.slug, chosen.model),
    )
    .map((offer) => {
      const descriptors = offer.model.capabilities?.optionDescriptors ?? [];
      // Another provider can name its options differently, so keep only the choices it understands.
      const same = wantedOptions.filter(
        (option) => invalidOptionSelections([option], descriptors).length === 0,
      );
      // The reasoning level carries over even under another name.
      const kept = [
        ...same,
        ...(effort === undefined ? [] : effortOption(effort, descriptors)).filter(
          ({ id }) => !same.some((option) => option.id === id),
        ),
      ];
      return { offer, kept, same: same.length };
    });
  // A removed provider leaves no driver to compare, so the shared options show the closest one.
  const closest = copySorted(
    elsewhere,
    (left, right) =>
      Number(right.offer.provider.driver === provider?.driver) -
        Number(left.offer.provider.driver === provider?.driver) || right.same - left.same,
  );
  for (const { offer, kept } of closest) {
    const result = select(offer, kept);
    if ("selection" in result)
      return {
        kind: "model",
        selection: result.selection,
        problem,
        note: `${wanted} is unavailable: ${reason} Used the same model on ${offer.provider.instanceId}.`,
      };
  }
  return { kind: "unavailable", wanted, reason: reason ?? "It cannot run now.", problem };
}

function resolveNamedDefault(
  seat: Extract<PluginModelRoleDefault, { kind: "model" }>,
  { usable, exclusionOf }: LiveOffers,
  { providers, settings, parentSelection }: ModelRoleEnvironment,
): ResolvedModelRoleSeat {
  const matches = usable.filter(
    (offer) => sameModel(offer.model.slug, seat.model) && isVisible(offer, settings),
  );
  const rank = ({ provider, model }: Offer) =>
    Number(model.slug !== seat.model) * 2 +
    Number(provider.instanceId !== parentSelection?.instanceId);
  for (const offer of copySorted(matches, (left, right) => rank(left) - rank(right))) {
    const result = withEffort(offer, seat.effort);
    if ("selection" in result) return { kind: "model", selection: result.selection };
  }
  const offered = providers.flatMap((provider) =>
    provider.models.flatMap((model) =>
      sameModel(model.slug, seat.model) ? [{ provider, model }] : [],
    ),
  );
  return {
    kind: "unavailable",
    wanted: seat.model,
    reason: "None of your providers can run this model now.",
    problem:
      offered.length === 0
        ? "default-not-offered"
        : offered.every((offer) => exclusionOf(offer) !== undefined)
          ? "excluded"
          : "default-not-usable",
  };
}

/**
 * One offer per maker, best first: the caller's model, the user's starred models, then each
 * provider's own default. Other models are not guessed at, since nothing says how good they are.
 */
function automaticOffers(
  { usable }: LiveOffers,
  { settings, parentSelection }: ModelRoleEnvironment,
): ReadonlyArray<Offer> {
  const rank = ({ provider, model }: Offer) => {
    if (provider.instanceId === parentSelection?.instanceId && model.slug === parentSelection.model)
      return 0;
    const starred = settings.favorites?.some(
      (favorite) => favorite.provider === provider.instanceId && favorite.model === model.slug,
    );
    if (starred) return 1;
    return model.isDefault || provider.models[0] === model ? 2 : undefined;
  };
  const makers = new Set<string>();
  const ranked = usable.flatMap((offer) => {
    const order = rank(offer);
    return order === undefined ||
      (order > 0 && (offer.model.isLegacy || !isVisible(offer, settings)))
      ? []
      : [{ offer, order }];
  });
  return copySorted(ranked, (left, right) => left.order - right.order)
    .flatMap(({ offer }) => {
      const maker = makerOf(offer.model.slug);
      if (makers.has(maker)) return [];
      makers.add(maker);
      return [offer];
    })
    .slice(0, DEFAULT_OFFER_LIMIT);
}

function resolveSeats(
  wanted: ReadonlyArray<PluginModelRoleSeat | PluginModelRoleDefault>,
  chosen: boolean,
  offers: LiveOffers,
  environment: ModelRoleEnvironment,
): ReadonlyArray<ResolvedModelRoleSeat> {
  const automatic = [...automaticOffers(offers, environment)];
  const seats = wanted.flatMap((seat): ReadonlyArray<ResolvedModelRoleSeat> => {
    if (seat.kind === "inherit") return [seat];
    if (seat.kind === "model")
      return [
        "selection" in seat
          ? resolveChosen(seat.selection, offers, environment)
          : resolveNamedDefault(seat, offers, environment),
      ];
    const auto = seat.effort === undefined ? {} : { effort: seat.effort };
    for (let offer = automatic.shift(); offer !== undefined; offer = automatic.shift()) {
      const result = withEffort(offer, seat.effort);
      if ("selection" in result) return [{ kind: "model", selection: result.selection, auto }];
    }
    // A default shrinks to the makers there are. A seat the user saved keeps its number.
    return chosen
      ? [
          {
            kind: "unavailable",
            wanted: "automatic",
            reason: "No other maker's model is available.",
            problem: "no-other-maker",
            auto,
          },
        ]
      : [];
  });
  return seats.length > 0 ? seats : [{ kind: "inherit" }];
}

/** Reads live providers and settings, so it is never a snapshot an agent has to keep up to date. */
export function resolveModelRoles(
  plugins: ReadonlyArray<Pick<ServerFeaturePlugin, "pluginId" | "available" | "modelRoles">>,
  environment: ModelRoleEnvironment,
): ReadonlyArray<ResolvedModelRole> {
  return plugins
    .filter(({ available }) => available)
    .flatMap(({ pluginId, modelRoles = [] }) => {
      const offers = liveOffers(pluginId, environment);
      const { pluginModelRoles } = environment.settings;
      return modelRoles.map((role) => {
        const id = pluginModelRoleId(pluginId, role.localId);
        const chosen = Object.hasOwn(pluginModelRoles, id) ? pluginModelRoles[id] : undefined;
        return {
          id,
          role,
          chosen: chosen !== undefined,
          seats: resolveSeats(chosen ?? role.defaults, chosen !== undefined, offers, environment),
        };
      });
    });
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
  if (wanted.kind !== "unavailable")
    return {
      type: "picked",
      seat: start + 1,
      target: wanted,
      ...(wanted.kind === "model" && wanted.note !== undefined && { note: wanted.note }),
    };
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
