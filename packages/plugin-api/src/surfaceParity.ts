/**
 * Every plugin surface must work on every T3 client. This table records how each client hosts
 * each surface. A plugin release that declares a surface some client cannot host fails
 * `assertPluginSurfaceParity`, so a plugin can never ship a feature to only some clients.
 */

export const PLUGIN_PLATFORMS = ["web", "desktop", "ios", "android"] as const;
export type PluginPlatform = (typeof PLUGIN_PLATFORMS)[number];

/** Compact covers phones and a folded Fold. Expanded covers an unfolded Fold, tablets and desktop. */
export const PLUGIN_LAYOUTS = ["compact", "expanded"] as const;
export type PluginLayout = (typeof PLUGIN_LAYOUTS)[number];

/** Host applications. Both mobile clients run on iOS and Android. */
export const PLUGIN_CLIENTS = ["web", "desktop", "mobile", "mobile-nitro"] as const;
export type PluginClient = (typeof PLUGIN_CLIENTS)[number];

export type PluginHostPath =
  /** The client renders the plugin's browser remote in its own page. */
  | "web-remote"
  /** The same browser remote in the embedded runtime, which has no session and reaches the host
   * only through the typed plugin bridge. */
  | "web-runtime"
  /** The client renders the plugin's React Native remote. */
  | "native-remote"
  /** The client draws the surface from declared data; no plugin code runs there. */
  | "host-drawn"
  /** Runs on the server and reaches every client and agent the same way. */
  | "server";

const VIEW_SURFACES = [
  "timeline.message",
  "timeline.actions",
  "sidebar.thread",
  "thread.details",
  "file.preview",
  "file.preview.actions",
  "thread.linked-items",
  "settings.section",
] as const;
const VIEW_KINDS = ["view.contribution", "view.decorator", "view.replacement"] as const;
type ViewSurfaceKind = `${(typeof VIEW_KINDS)[number]}:${(typeof VIEW_SURFACES)[number]}`;

export const PLUGIN_CONTRIBUTION_KINDS = [
  "pull-request.code-view",
  "toolbar",
  "decorator",
  "replacement",
  "composer.editor",
  "composer.drafts",
  "composer.layout",
  "composer.intent.prepare",
  "composer.intent.validate",
  "composer.context.codec",
  "navigation.page",
  "settings.page",
  "workspace.panel",
  "search.source",
  "command",
  "sidebar.collection",
  "browser.toolbar",
  "browser.menu",
  "browser.panel",
  "browser.navigation.deny",
  ...VIEW_KINDS,
] as const;
export type PluginContributionKind = (typeof PLUGIN_CONTRIBUTION_KINDS)[number];

const SCREEN_PLACEMENTS = ["sidebar", "thread-actions", "composer-actions"] as const;

/** Surfaces a release declares outside `contributions`. */
export const PLUGIN_RELEASE_SURFACE_KINDS = [
  "installation",
  "screen",
  ...SCREEN_PLACEMENTS.map((placement) => `screen.placement:${placement}` as const),
  "screen.view",
  "settings.model-role",
  "provider",
  "provider.preparation",
  "preview",
  "native.page",
  "tool",
  "server",
] as const;
export type PluginReleaseSurfaceKind = (typeof PLUGIN_RELEASE_SURFACE_KINDS)[number];

/** View kinds are hosted per surface, so their key names both. */
export type PluginSurfaceKind =
  | Exclude<PluginContributionKind, (typeof VIEW_KINDS)[number]>
  | ViewSurfaceKind
  | PluginReleaseSurfaceKind;

export const PLUGIN_SURFACE_KINDS: ReadonlyArray<PluginSurfaceKind> = [
  ...PLUGIN_CONTRIBUTION_KINDS.filter(
    (kind): kind is Exclude<PluginContributionKind, (typeof VIEW_KINDS)[number]> =>
      !(VIEW_KINDS as ReadonlyArray<string>).includes(kind),
  ),
  ...VIEW_KINDS.flatMap((kind) =>
    VIEW_SURFACES.map((surface) => `${kind}:${surface}` as ViewSurfaceKind),
  ),
  ...PLUGIN_RELEASE_SURFACE_KINDS,
];

type HostRow = { readonly [C in PluginClient]: PluginHostPath | null };

const web = { web: "web-remote", desktop: "web-remote" } as const;
const everywhere = (path: PluginHostPath): HostRow => ({
  web: path,
  desktop: path,
  mobile: path,
  "mobile-nitro": path,
});
/** A surface no mobile client hosts yet. A release that declares one fails the parity check. */
const webOnly: HostRow = { ...web, mobile: null, "mobile-nitro": null };
/** Mounted by both mobile clients' plugin runtime; client-runtime's tests hold this to its mounts. */
const embedded: HostRow = { ...web, mobile: "web-runtime", "mobile-nitro": "web-runtime" };

/** Host views both mobile clients draw natively, with the plugin views around them in the runtime. */
const EMBEDDED_VIEWS: ReadonlySet<string> = new Set([
  ...VIEW_KINDS.map((kind) => `${kind}:thread.linked-items`),
  // Each mobile client draws a thread's details natively, with its plugin views in a strip below.
  ...VIEW_KINDS.map((kind) => `${kind}:thread.details`),
  // Each mobile client opens a file's actions and preview contributions, one at a time, over the
  // file it read.
  "view.contribution:file.preview.actions",
  "view.contribution:file.preview",
  // A file's actions that a plugin decorates or replaces open together in the runtime, composed
  // as web's actions strip.
  "view.decorator:file.preview.actions",
  "view.replacement:file.preview.actions",
  // A file that a plugin decorates or replaces opens in the runtime, over web's source viewer.
  "view.decorator:file.preview",
  "view.replacement:file.preview",
  // Each mobile client hosts a section's views with it under web's section id. A section with no
  // native control there takes contributions only, as settingsSection.ts gates it per section.
  ...VIEW_KINDS.map((kind) => `${kind}:settings.section`),
]);

/**
 * How each client hosts each surface. `null` means the client cannot host it, so no plugin may
 * declare that surface until it can. Adding a surface kind without a row fails type checking.
 */
export const PLUGIN_SURFACE_HOSTS: { readonly [K in PluginSurfaceKind]: HostRow } = {
  "pull-request.code-view": embedded,
  toolbar: embedded,
  decorator: webOnly,
  replacement: webOnly,
  "composer.editor": webOnly,
  "composer.drafts": embedded,
  "composer.layout": webOnly,
  "composer.intent.prepare": embedded,
  "composer.intent.validate": embedded,
  "composer.context.codec": embedded,
  "navigation.page": embedded,
  "settings.page": embedded,
  "workspace.panel": embedded,
  "search.source": embedded,
  command: embedded,
  // Both mobile clients run admitted policies in a headless runtime page beside their thread list.
  "sidebar.collection": embedded,
  "browser.toolbar": embedded,
  "browser.menu": embedded,
  "browser.panel": embedded,
  // The server denies these origins in streamed tabs, and both mobile clients' own webviews (local
  // previews) refuse them natively. Mobile stays unclaimed until those native policies are tested.
  "browser.navigation.deny": webOnly,
  ...(Object.fromEntries(
    VIEW_KINDS.flatMap((kind) =>
      VIEW_SURFACES.map((surface) => {
        const key = `${kind}:${surface}` as const;
        return [key, EMBEDDED_VIEWS.has(key) ? embedded : webOnly];
      }),
    ),
  ) as { readonly [K in ViewSurfaceKind]: HostRow }),
  installation: everywhere("host-drawn"),
  screen: everywhere("host-drawn"),
  "screen.placement:sidebar": everywhere("host-drawn"),
  "screen.placement:thread-actions": everywhere("host-drawn"),
  "screen.placement:composer-actions": everywhere("host-drawn"),
  // A screen's live view. The mobile runtime page can mount one, but neither mobile client opens it
  // yet: each still draws the screen itself.
  "screen.view": webOnly,
  "settings.model-role": everywhere("host-drawn"),
  provider: everywhere("host-drawn"),
  "provider.preparation": everywhere("host-drawn"),
  preview: everywhere("host-drawn"),
  // A native page reaches web and desktop through the same-named web page it must pair with. Nitro
  // runs no React Native remote; it hosts a paired page exactly as it hosts that web page, so
  // `pluginSurfaceParity` takes Nitro's host from the paired page's row, never from this one.
  "native.page": {
    web: "web-remote",
    desktop: "web-remote",
    mobile: "native-remote",
    "mobile-nitro": null,
  },
  tool: everywhere("server"),
  server: everywhere("server"),
};

export interface PluginSurface {
  /** `<pluginId>/<localId>` for a declared item, or `<pluginId>` for a release-wide surface. */
  readonly id: string;
  readonly kind: PluginSurfaceKind;
  readonly hosts: HostRow;
}

/** Release fields that carry identity, versions or build data rather than a surface. */
const IDENTITY_FIELDS = new Set([
  "format",
  "pluginId",
  "releaseId",
  "hostApiVersion",
  "effectVersion",
  "reactVersion",
  "reactNativeVersion",
  "runtimeVersion",
  "title",
  "description",
  "artifacts",
  "artifact",
  "platforms",
  "requiredCapabilities",
  "state",
  "icon",
  "homepage",
]);
/** Release fields whose behaviour runs on the server and reaches every client through it. */
const SERVER_FIELDS = new Set([
  "operations",
  "historySearch",
  "evidence",
  "contexts",
  "providedServices",
  "requiredServices",
  "optionalServices",
  "threadKinds",
  "projectStorage",
  "projectStorageWatch",
  "projectWorkers",
  "domains",
  "modelEvaluation",
  "agentCommands",
  "skillPack",
  "nativeInput",
  "finalizations",
  "subscriptions",
  "resources",
  "usageLimitSources",
]);

type JsonObject = { readonly [key: string]: unknown };
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const entries = (value: unknown): ReadonlyArray<JsonObject> =>
  Array.isArray(value) ? value.filter(isObject) : [];
const text = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback);

function contributionKind(contribution: JsonObject): PluginSurfaceKind | string {
  const kind = text(contribution.kind, "<missing kind>");
  if ((VIEW_KINDS as ReadonlyArray<string>).includes(kind))
    return `${kind}:${text(contribution.surface, "<missing surface>")}`;
  return kind;
}

const isSurfaceKind = (kind: string): kind is PluginSurfaceKind =>
  Object.hasOwn(PLUGIN_SURFACE_HOSTS, kind);

function releasesOf(input: unknown): ReadonlyArray<JsonObject> {
  // One plugin's releases together, such as its feature release and its native release.
  if (Array.isArray(input)) return input.flatMap(releasesOf);
  if (!isObject(input)) throw new Error("A plugin release must be a JSON object.");
  // A companion manifest carries one release per platform variant.
  if (Array.isArray(input.variants))
    return entries(input.variants).map((variant) => {
      if (!isObject(variant.release)) throw new Error("A release variant has no release.");
      return variant.release;
    });
  return [input];
}

/**
 * Lists every surface a published release declares and how each client hosts it. Accepts feature,
 * UI, provider, native and companion-manifest releases. Unknown kinds and unknown release fields
 * are reported with no host, so a new surface cannot pass until every client hosts it.
 */
export function pluginSurfaceParity(input: unknown): ReadonlyArray<PluginSurface> {
  const surfaces: PluginSurface[] = [];
  const unknownHost = { web: null, desktop: null, mobile: null, "mobile-nitro": null };
  const releases = releasesOf(input);
  for (const release of releases) {
    const pluginId = text(release.pluginId, "<missing pluginId>");
    const add = (kind: string, localId?: unknown) =>
      surfaces.push({
        id: localId === undefined ? pluginId : `${pluginId}/${text(localId, "<missing localId>")}`,
        kind: kind as PluginSurfaceKind,
        hosts: isSurfaceKind(kind) ? PLUGIN_SURFACE_HOSTS[kind] : unknownHost,
      });
    add("installation");
    const isNative = typeof release.reactNativeVersion === "string";
    // Each same-named web page, by local ID, with the kind that hosts it.
    const webPages = new Map<unknown, ReadonlyArray<"navigation.page" | "settings.page">>();
    for (const page of releases
      .filter((other) => other.pluginId === release.pluginId)
      .flatMap((other) => entries(other.contributions)))
      if (page.kind === "navigation.page" || page.kind === "settings.page")
        webPages.set(page.localId, [...(webPages.get(page.localId) ?? []), page.kind]);
    for (const [field, value] of Object.entries(release)) {
      if (IDENTITY_FIELDS.has(field)) continue;
      if (SERVER_FIELDS.has(field)) {
        add("server", field);
        continue;
      }
      switch (field) {
        case "contributions":
          for (const contribution of entries(value))
            add(contributionKind(contribution), contribution.localId);
          break;
        case "screens":
          for (const screen of entries(value)) {
            add("screen", screen.localId);
            for (const placement of Array.isArray(screen.placements) ? screen.placements : [])
              add(`screen.placement:${text(placement, "<invalid>")}`, screen.localId);
            if (screen.view !== undefined) add("screen.view", screen.localId);
          }
          break;
        case "views":
          // A browser release names its screens' views, without the screens.
          for (const localId of Array.isArray(value) ? value : []) add("screen.view", localId);
          break;
        case "tools":
          for (const tool of entries(value)) add("tool", tool.localId);
          break;
        case "modelRoles":
          for (const role of entries(value)) add("settings.model-role", role.localId);
          break;
        case "providers":
          for (const provider of entries(value)) add("provider", provider.localId);
          break;
        case "preparations":
          for (const preparation of entries(value))
            add("provider.preparation", preparation.localId);
          break;
        case "previews":
          for (const preview of entries(value)) add("preview", preview.localId);
          break;
        case "pages":
          if (!isNative) {
            add(`<unknown field> pages`);
            break;
          }
          // A native page must pair with a same-named web page, or web and desktop lack it.
          for (const page of entries(value)) {
            const paired = webPages.get(page.localId);
            if (!paired) {
              add("native.page:unpaired", page.localId);
              continue;
            }
            // Nitro opens the paired page in its plugin runtime, so it hosts the native page only
            // where it hosts every page of that name.
            const nitro = paired.every((kind) => PLUGIN_SURFACE_HOSTS[kind]["mobile-nitro"])
              ? PLUGIN_SURFACE_HOSTS[paired[0]!]["mobile-nitro"]
              : null;
            surfaces.push({
              id: `${pluginId}/${text(page.localId, "<missing localId>")}`,
              kind: "native.page",
              hosts: { ...PLUGIN_SURFACE_HOSTS["native.page"], "mobile-nitro": nitro },
            });
          }
          break;
        default:
          add(`<unknown field> ${field}`);
      }
    }
  }
  return surfaces;
}

export interface PluginParityGap {
  readonly id: string;
  readonly kind: string;
  readonly clients: ReadonlyArray<PluginClient>;
}

/** Each gap once, though a companion repeats its release for every platform variant. */
export function pluginParityGaps(input: unknown): ReadonlyArray<PluginParityGap> {
  const seen = new Set<string>();
  return pluginSurfaceParity(input).flatMap(({ id, kind, hosts }) => {
    const clients = PLUGIN_CLIENTS.filter((client) => hosts[client] === null);
    const key = `${id}\u0000${kind}`;
    if (clients.length === 0 || seen.has(key)) return [];
    seen.add(key);
    return [{ id, kind, clients }];
  });
}

/** Throws when any declared surface lacks a host on any client, naming each gap. */
export function assertPluginSurfaceParity(input: unknown): void {
  const gaps = pluginParityGaps(input);
  if (gaps.length === 0) return;
  throw new Error(
    `Plugin surfaces lack a host on some clients: ${gaps
      .map(({ id, kind, clients }) => `${id} (${kind}) on ${clients.join(", ")}`)
      .join("; ")}.`,
  );
}
