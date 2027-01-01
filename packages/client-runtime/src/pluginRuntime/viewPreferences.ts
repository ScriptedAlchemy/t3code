import type { PluginCapability } from "./capabilities.ts";
import type { PluginRuntimeMethod, PluginRuntimeMount, PluginRuntimeParams } from "./protocol.ts";

/**
 * Each plugin's saved choices for its views, kept per environment and plugin. A plugin's page on
 * mobile has no lasting browser storage, so the host keeps them and hands each plugin only its own.
 */

/** What one plugin saved: its keys and their JSON values. */
export type ViewPreferenceValues = Readonly<Record<string, unknown>>;
/** The saved choices of the plugins in one mount, by plugin id. */
export type ViewPreferenceSnapshot = Readonly<Record<string, ViewPreferenceValues>>;

type Saved = Readonly<Record<string, Readonly<Record<string, ViewPreferenceValues>>>>;

/** A plugin may keep, say, recent threads' filters under one key, but not grow without bound. */
export const VIEW_PREFERENCE_LIMITS = {
  keyChars: 128,
  valueChars: 32_768,
  keysPerPlugin: 64,
} as const;

const EMPTY: ViewPreferenceValues = Object.freeze({});

/** The value as JSON text, or null when it is not JSON or is too large to keep. */
function jsonOf(value: unknown): string | null {
  try {
    const text = JSON.stringify(value);
    return text !== undefined && text.length <= VIEW_PREFERENCE_LIMITS.valueChars ? text : null;
  } catch {
    return null;
  }
}

/**
 * One plugin's values after a write, or null when the host refuses it: a key that is empty or too
 * long, a value that is not JSON or too large, or a new key past the plugin's limit. Undefined
 * removes the key. The stored value is a JSON copy, so the page never shares an object with it.
 */
export function writeViewPreference(
  values: ViewPreferenceValues,
  key: string,
  value: unknown,
): ViewPreferenceValues | null {
  if (key.length === 0 || key.length > VIEW_PREFERENCE_LIMITS.keyChars) return null;
  if (value === undefined) {
    if (!Object.hasOwn(values, key)) return values;
    const { [key]: _removed, ...rest } = values;
    return rest;
  }
  const text = jsonOf(value);
  if (text === null) return null;
  if (
    !Object.hasOwn(values, key) &&
    Object.keys(values).length >= VIEW_PREFERENCE_LIMITS.keysPerPlugin
  )
    return null;
  return { ...values, [key]: JSON.parse(text) as unknown };
}

/** Each listed plugin's saved values in one environment; a plugin with none gets an empty set. */
function viewPreferenceSnapshot(
  saved: Saved,
  environmentId: string,
  pluginIds: ReadonlyArray<string>,
): ViewPreferenceSnapshot {
  const environment = saved[environmentId];
  return Object.fromEntries(pluginIds.map((id) => [id, environment?.[id] ?? EMPTY]));
}

/** The saved file read back, keeping only well-formed plugins; anything else reads as nothing. */
function decodeViewPreferences(text: string | null): Saved {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    const environments = (parsed as { readonly environments?: unknown } | null)?.environments;
    if (typeof environments !== "object" || environments === null) return {};
    const saved: Record<string, Record<string, ViewPreferenceValues>> = {};
    for (const [environmentId, plugins] of Object.entries(environments)) {
      if (typeof plugins !== "object" || plugins === null) continue;
      for (const [pluginId, values] of Object.entries(plugins)) {
        if (typeof values !== "object" || values === null || Array.isArray(values)) continue;
        (saved[environmentId] ??= {})[pluginId] = values as ViewPreferenceValues;
      }
    }
    return saved;
  } catch {
    return {};
  }
}

const encode = (saved: Saved) => JSON.stringify({ version: 1, environments: saved });

/** Where a client keeps the saved file. Loading may be slow; saving may finish later. */
export interface ViewPreferenceStorage {
  readonly load: () => Promise<string | null>;
  readonly save: (text: string) => void;
}

/**
 * Saves the newest text once changes pause, one write at a time, so a slow earlier write never
 * lands after a later one. A failed write is dropped; the next save writes the whole file again.
 */
export function latestTextSaver(
  write: (text: string) => Promise<void>,
  delayMs: number,
): (text: string) => void {
  let next: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = false;
  const drain = async () => {
    if (writing) return;
    writing = true;
    while (next !== null) {
      const text = next;
      next = null;
      await write(text).catch(() => undefined);
    }
    writing = false;
  };
  return (text) => {
    next = text;
    clearTimeout(timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- Both mobile clients save outside an Effect runtime.
    timer = setTimeout(() => void drain(), delayMs);
  };
}

/**
 * The client's saved view choices. Reads come from memory once the file has loaded; every write
 * saves the whole file. Writes made before the file loads apply on top of what it held. When the
 * file cannot be read, choices stay in memory and the file is left alone, so a passing read
 * failure never replaces it with only this run's choices; the next launch reads it again.
 */
export function createViewPreferenceStore(storage: ViewPreferenceStorage) {
  let saved: Saved = {};
  let loaded = false;
  let writable = false;
  const pending: Array<(current: Saved) => Saved> = [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const commit = (next: Saved) => {
    if (next === saved) return;
    saved = next;
    if (writable) storage.save(encode(saved));
    notify();
  };
  const ready = storage
    .load()
    .then(
      (text) => ({ read: decodeViewPreferences(text), readable: true }),
      () => ({ read: {} as Saved, readable: false }),
    )
    .then(({ read, readable }) => {
      loaded = true;
      writable = readable;
      let next: Saved = read;
      for (const apply of pending.splice(0)) next = apply(next);
      saved = next;
      if (writable && next !== read) storage.save(encode(saved));
      notify();
    });
  const update = (apply: (current: Saved) => Saved) => {
    if (!loaded) pending.push(apply);
    commit(apply(saved));
  };
  return {
    ready,
    isLoaded: () => loaded,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    snapshot: (environmentId: string, pluginIds: ReadonlyArray<string>) =>
      viewPreferenceSnapshot(saved, environmentId, pluginIds),
    /** Saves one value for a plugin in an environment; false when the host refuses it. */
    set(environmentId: string, pluginId: string, key: string, value: unknown): boolean {
      const current = saved[environmentId]?.[pluginId] ?? EMPTY;
      if (writeViewPreference(current, key, value) === null) return false;
      update((state) => {
        const values = writeViewPreference(state[environmentId]?.[pluginId] ?? EMPTY, key, value);
        if (values === null) return state;
        return { ...state, [environmentId]: { ...state[environmentId], [pluginId]: values } };
      });
      return true;
    },
    /** Forgets everything saved for an environment, as when it is removed from this device. */
    eraseEnvironment(environmentId: string) {
      update((state) => {
        if (!Object.hasOwn(state, environmentId)) return state;
        const { [environmentId]: _erased, ...rest } = state;
        return rest;
      });
    },
  };
}

export type ViewPreferenceStore = ReturnType<typeof createViewPreferenceStore>;

/**
 * What a host view's page saves through: one environment's store, and only for the plugins the
 * mount admitted. Anything else, or a value the store refuses, answers `refused`.
 */
export function viewPreferenceSaver(
  store: Pick<ViewPreferenceStore, "set">,
  environmentId: string | null,
  pluginIds: ReadonlyArray<string>,
) {
  return async (params: {
    readonly pluginId: string;
    readonly key: string;
    readonly value?: unknown;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: "refused" }> =>
    environmentId !== null &&
    pluginIds.includes(params.pluginId) &&
    store.set(environmentId, params.pluginId, params.key, params.value)
      ? { ok: true }
      : { ok: false, code: "refused" };
}

/** What a client gives a host view's page: where it keeps the plugins' choices, read per save. */
export interface ViewServices {
  readonly preferences: Pick<ViewPreferenceStore, "set">;
}

const VIEW_METHODS = ["view.setPreference"] as const satisfies ReadonlyArray<PluginRuntimeMethod>;

/** A host view's page saves choices only for a plugin admitted in it, under that plugin's id. */
function viewsAdmit(mount: PluginRuntimeMount, method: PluginRuntimeMethod, params: unknown) {
  if (method !== "view.setPreference") return false;
  const { pluginId } = params as PluginRuntimeParams<"view.setPreference">;
  return (
    mount.surface === "view" &&
    (mount.view === "thread.linked-items" || mount.view === "thread.details") &&
    mount.admitted.some((release) => release.pluginId === pluginId)
  );
}

/**
 * The host views' capability: linked items and thread details save their plugins' choices in the
 * mount's environment, for the plugins it admitted. A client that keeps none answers unavailable.
 */
export const viewsCapability: PluginCapability<ViewServices> = {
  id: "views",
  methods: VIEW_METHODS,
  admits: viewsAdmit,
  handlers: (mount, services) =>
    mount.surface === "view" &&
    (mount.view === "thread.linked-items" || mount.view === "thread.details") &&
    services !== undefined
      ? {
          "view.setPreference": viewPreferenceSaver(
            services.preferences,
            mount.scope.environmentId,
            mount.admitted.map((release) => release.pluginId),
          ),
        }
      : {},
};
