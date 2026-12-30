import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { PluginModelRole, ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { PluginModelRoleSeat, ServerSettings } from "@t3tools/contracts/settings";
import {
  effortOption,
  resolveModelRoles,
  type ModelRoleEffort,
  type ResolvedModelRole,
} from "@t3tools/shared/modelRoles";
import * as Equal from "effect/Equal";

export const MAX_MODEL_ROLE_SEATS = 8;

/** The plugin's roles, where the machine runs it and can save choices for them. */
export function pluginWithModelRoles(
  serverConfig: Pick<ServerConfig, "environment" | "featurePlugins"> | null,
  pluginId: string,
): ServerFeaturePlugin | undefined {
  if (serverConfig?.environment.capabilities.pluginModelRoles !== true) return undefined;
  return serverConfig.featurePlugins?.find(
    (plugin) => plugin.pluginId === pluginId && plugin.available && plugin.modelRoles?.length,
  );
}

export function pluginRoleSettings(config: ServerConfig | null, pluginId: string) {
  if (!config) return undefined;
  const plugin = pluginWithModelRoles(config, pluginId);
  if (!plugin) return undefined;
  const { providers, settings } = config;
  const roles = resolveModelRoles([plugin], {
    providers,
    // Clients don't know which instances lack an adapter. The server checks each task.
    capableInstanceIds: new Set(providers.map(({ instanceId }) => instanceId)),
    settings,
    // Preview a new thread. The server uses the thread's own model.
    parentSelection: settings.defaultModelSelection ?? undefined,
  });
  return { plugin, roles };
}

type SavedRoles = ServerSettings["pluginModelRoles"];
export type ModelRoleSeats = SavedRoles[string];

/** A seat while it is edited. Null stands for a plugin default that no provider can run. */
export type DraftSeat = PluginModelRoleSeat | null;

const THREAD_MODEL: PluginModelRoleSeat = { kind: "inherit" };

/** The saved seats, or the models the plugin's defaults resolve to now. */
export function draftSeats(role: ResolvedModelRole, saved: SavedRoles): ReadonlyArray<DraftSeat> {
  if (role.chosen) return saved[role.id]!;
  return role.seats.map((seat) =>
    seat.kind === "inherit"
      ? THREAD_MODEL
      : seat.auto !== undefined
        ? { kind: "auto", ...seat.auto }
        : seat.kind === "model"
          ? { kind: "model", selection: seat.selection }
          : null,
  );
}

/**
 * What to save. A default that can't run has no provider to save, so it becomes what T3 does with
 * it now: a panel runs it on the thread's model, and a pool skips it.
 */
export function seatsToSave(
  kind: PluginModelRole["kind"],
  draft: ReadonlyArray<DraftSeat>,
): ModelRoleSeats {
  const [first = THREAD_MODEL, ...rest] = draft.flatMap(
    (seat) => seat ?? (kind === "panel" ? [THREAD_MODEL] : []),
  );
  return [first, ...rest];
}

function withEffort(
  selection: ModelSelection,
  effort: ModelRoleEffort,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ModelSelection {
  const [option] = effortOption(effort, descriptors);
  if (option === undefined) return selection;
  const options = selection.options ?? [];
  return {
    ...selection,
    options: options.some(({ id }) => id === option.id)
      ? options.map((current) => (current.id === option.id ? option : current))
      : [...options, option],
  };
}

/** The roles that change when every model is set to one reasoning level. */
export function rolesAtEffort(
  roles: ReadonlyArray<ResolvedModelRole>,
  saved: SavedRoles,
  effort: ModelRoleEffort,
  descriptorsOf: (selection: ModelSelection) => ReadonlyArray<ProviderOptionDescriptor>,
) {
  const changes: Record<string, ModelRoleSeats> = {};
  /** Roles whose unavailable defaults are not in the saved seats. */
  let incomplete = 0;
  for (const role of roles) {
    const draft = draftSeats(role, saved);
    const next = draft.map((seat) =>
      seat?.kind === "model"
        ? { ...seat, selection: withEffort(seat.selection, effort, descriptorsOf(seat.selection)) }
        : seat?.kind === "auto"
          ? { ...seat, effort }
          : seat,
    );
    if (Equal.equals(next, draft)) continue;
    changes[role.id] = seatsToSave(role.role.kind, next);
    if (next.includes(null)) incomplete += 1;
  }
  return { changes, incomplete };
}

/** One entry per line, as the user typed them, without blanks and repeats. */
export const parseExclusions = (text: string) => [
  ...new Set(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== ""),
  ),
];

/** Undoes a save of these roles; null returns one to the plugin's defaults. */
export const previousRoles = (roleIds: ReadonlyArray<string>, saved: SavedRoles) =>
  Object.fromEntries(roleIds.map((id) => [id, saved[id] ?? null]));

export function moveSeat(draft: ReadonlyArray<DraftSeat>, from: number, to: number) {
  const next = [...draft];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}
