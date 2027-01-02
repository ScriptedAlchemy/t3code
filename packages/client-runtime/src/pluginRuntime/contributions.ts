import {
  BrowserFeatureSelection,
  FEATURE_SELECTION_PATH,
} from "@t3tools/plugin-api/browser-selection";
import type { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import * as Schema from "effect/Schema";

import type { BrowserOriginPolicy } from "@t3tools/plugin-api/browser-host-policy";
import type { UiCommandShortcut } from "@t3tools/plugin-api/ui";

import { browserNavigationPolicy } from "./browser.ts";
import {
  PLUGIN_RUNTIME_HOSTED_KINDS,
  type PluginRuntimeHostedKind,
  type PluginRuntimeSurface,
} from "./protocol.ts";

const decodeSelection = Schema.decodeUnknownSync(BrowserFeatureSelection);

/** Composer contributions by the part of the native composer they draw. */
export type ComposerPart = "toolbar" | "editor" | "decorator" | "replacement" | "layout";
const COMPOSER_PART_OF_KIND = {
  toolbar: "toolbar",
  "composer.editor": "editor",
  decorator: "decorator",
  replacement: "replacement",
  "composer.layout": "layout",
} as const;
type ComposerPartKind = keyof typeof COMPOSER_PART_OF_KIND;
const KIND_OF_COMPOSER_PART: { readonly [P in ComposerPart]: ComposerPartKind } = {
  toolbar: "toolbar",
  editor: "composer.editor",
  decorator: "decorator",
  replacement: "replacement",
  layout: "composer.layout",
};

export interface PluginRuntimeContribution {
  /** `<pluginId>/<localId>`, as the runtime's registry names it. */
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly surface: PluginRuntimeSurface;
  /** The host view a view contribution attaches to. */
  readonly view?: string;
  /** Whether a view adds itself, wraps the host's view or replaces it. */
  readonly viewKind?: "view.contribution" | "view.decorator" | "view.replacement";
  /** Which part a `composer.surface` contribution draws: its toolbar or the active editor. */
  readonly composerPart?: ComposerPart;
  /** The payload schema a `composer.context` codec declares; a record of another one is not its. */
  readonly codecSchemaVersion?: number;
  /** Which composer intent hook a `composer.intent` contribution declares. */
  readonly intentKind?: "composer.intent.prepare" | "composer.intent.validate";
  readonly title: string;
  readonly order: number;
  /** The fields a settings page declares, whose saved values the host resolves for it. */
  readonly fields?: ReadonlyArray<PluginSettingField>;
  /** What a command needs open to run: the host lists it only there. */
  readonly commandScope?: "environment" | "project" | "thread" | "composer";
  readonly searchTerms?: ReadonlyArray<string>;
  /** A command's declared key, held with the primary modifier. */
  readonly shortcut?: UiCommandShortcut;
  /** Where a browser contribution sits on the thread browser. */
  readonly browserPlacement?: "browser.toolbar" | "browser.menu" | "browser.panel";
}

/** The contributions of the enabled browser releases a server serves, by the surface that hosts them. */
export function pluginRuntimeContributions(
  selection: unknown,
): ReadonlyArray<PluginRuntimeContribution> {
  const { plugins } = decodeSelection(selection);
  return plugins
    .flatMap(({ enabled, release }) => {
      if (!enabled) return [];
      const base = (localId: string, order: number) => ({
        id: `${release.pluginId}/${localId}`,
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        order,
      });
      return release.contributions.flatMap((contribution): PluginRuntimeContribution[] => {
        switch (contribution.kind) {
          case "pull-request.code-view":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: contribution.kind,
                title: contribution.label,
              },
            ];
          case "toolbar":
          case "composer.editor":
          case "decorator":
          case "replacement":
          case "composer.layout":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "composer.surface",
                composerPart: COMPOSER_PART_OF_KIND[contribution.kind],
                title: contribution.localId,
              },
            ];
          case "composer.drafts":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "composer.drafts",
                title: contribution.localId,
              },
            ];
          case "composer.context.codec":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "composer.context",
                codecSchemaVersion: contribution.schemaVersion,
                title: contribution.localId,
              },
            ];
          case "composer.intent.prepare":
          case "composer.intent.validate":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "composer.intent",
                intentKind: contribution.kind,
                title: contribution.localId,
              },
            ];
          case "command":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "command",
                title: contribution.title,
                commandScope: contribution.scope,
                searchTerms: contribution.searchTerms ?? [],
                ...(contribution.shortcut !== undefined && { shortcut: contribution.shortcut }),
              },
            ];
          case "view.contribution":
          case "view.decorator":
          case "view.replacement":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "view",
                view: contribution.surface,
                viewKind: contribution.kind,
                title: contribution.localId,
              },
            ];
          case "settings.page":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: contribution.kind,
                title: contribution.title,
                fields: contribution.fields ?? [],
              },
            ];
          case "navigation.page":
          case "workspace.panel":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: contribution.kind,
                title: contribution.title,
              },
            ];
          case "sidebar.collection":
          case "search.source":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: contribution.kind,
                title: contribution.localId,
              },
            ];
          case "browser.toolbar":
          case "browser.menu":
          case "browser.panel":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "browser",
                browserPlacement: contribution.kind,
                title: contribution.localId,
              },
            ];
          default:
            return [];
        }
      });
    })
    .concat(
      plugins.flatMap(({ enabled, release: { pluginId, releaseId, views = [] } }) =>
        (enabled ? views : []).map((localId) => ({
          id: `${pluginId}/${localId}`,
          pluginId,
          releaseId,
          surface: "screen.view" as const,
          title: localId,
          order: 0,
        })),
      ),
    )
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/** The surface parity kind a listed contribution declares, such as `view.contribution:file.preview.actions`. */
export function pluginRuntimeKind(
  contribution: Pick<
    PluginRuntimeContribution,
    "surface" | "view" | "viewKind" | "browserPlacement" | "intentKind" | "composerPart"
  >,
): string {
  if (contribution.surface === "view") return `${contribution.viewKind}:${contribution.view}`;
  if (contribution.surface === "browser") return contribution.browserPlacement ?? "browser";
  if (contribution.surface === "composer.intent")
    return contribution.intentKind ?? "composer.intent";
  if (contribution.surface === "composer.surface")
    return KIND_OF_COMPOSER_PART[contribution.composerPart ?? "toolbar"];
  if (contribution.surface === "composer.context") return "composer.context.codec";
  return contribution.surface;
}

/**
 * Whether a listed contribution is one of these hosted kinds. Hosts place a contribution only through
 * this, so a kind the parity table does not host on mobile never reaches a mobile screen.
 */
export function isPluginRuntimeKind(
  contribution: Pick<
    PluginRuntimeContribution,
    "surface" | "view" | "viewKind" | "browserPlacement" | "intentKind" | "composerPart"
  >,
  ...kinds: ReadonlyArray<PluginRuntimeHostedKind>
): boolean {
  const kind = pluginRuntimeKind(contribution);
  return (
    (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind) &&
    (kinds as ReadonlyArray<string>).includes(kind)
  );
}

/** The contributions a server serves, with the deny rules of the same selection. */
export interface PluginRuntimeSelection {
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  readonly navigation: BrowserOriginPolicy;
}

/**
 * Reads the public selection the web app and the runtime page both compose. A server without one
 * serves no plugins; a selection that cannot be decoded rejects, and its caller blocks navigation.
 */
export async function readPluginRuntimeSelection(
  httpBaseUrl: string,
  signal: AbortSignal,
): Promise<PluginRuntimeSelection> {
  const none = {
    contributions: [],
    navigation: browserNavigationPolicy({ format: 1, plugins: [] }),
  };
  const url = URL.parse(FEATURE_SELECTION_PATH, httpBaseUrl);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return none;
  // oxlint-disable-next-line effecttsgo/global-fetch -- read by native views outside Effect, like plugin visuals.
  const response = await fetch(url.href, {
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
  if (response.status !== 200) return none;
  const selection: unknown = await response.json();
  return {
    contributions: pluginRuntimeContributions(selection),
    navigation: browserNavigationPolicy(selection),
  };
}

const sharedSelections = new Map<
  string,
  { readonly key: unknown; readonly read: Promise<PluginRuntimeSelection> }
>();

/**
 * One read of a server's selection for every view that shows it. A thread screen mounts several
 * such views, and each used to read the selection itself on every config change. `key` is what the
 * caller reads again for; the same key on the same server answers from the read already made.
 */
export function readSharedPluginRuntimeSelection(
  httpBaseUrl: string,
  key: unknown,
): Promise<PluginRuntimeSelection> {
  const held = sharedSelections.get(httpBaseUrl);
  if (held !== undefined && held.key === key) return held.read;
  // Never aborted: a view that leaves must not end the read the others wait for.
  const read = readPluginRuntimeSelection(httpBaseUrl, new AbortController().signal);
  sharedSelections.set(httpBaseUrl, { key, read });
  // A failed read is not kept, so the next view to ask reads again.
  read.catch(() => {
    if (sharedSelections.get(httpBaseUrl)?.read === read) sharedSelections.delete(httpBaseUrl);
  });
  return read;
}

/**
 * The runtime page a native page opens on a client without React Native remotes: the same-named
 * `navigation.page`, else `settings.page`, that the native release must pair it with. Null when the
 * server serves neither, so the client shows the page as unavailable rather than guessing.
 */
export function pairedRuntimePage(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  pageId: string,
): (PluginRuntimeContribution & { readonly surface: "navigation.page" | "settings.page" }) | null {
  const find = (surface: "navigation.page" | "settings.page") =>
    contributions.find((entry) => entry.id === pageId && entry.surface === surface);
  const page = find("navigation.page") ?? find("settings.page");
  return page ? { ...page, surface: page.surface as "navigation.page" | "settings.page" } : null;
}

/**
 * Which composer parts a native composer draws for the admitted releases, among `kinds`. Hosts
 * pass the parts the runtime hosts; tests pass a part still unclaimed to exercise its wiring.
 */
export function composerPartsToShow(
  contributions: ReadonlyArray<PluginRuntimeContribution>,
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
  kinds: ReadonlyArray<ComposerPartKind>,
): { readonly toolbar: boolean; readonly editor: boolean; readonly composer: boolean } {
  const shown = contributions.filter(
    (entry) =>
      (kinds as ReadonlyArray<string>).includes(pluginRuntimeKind(entry)) &&
      admitted.some(
        (release) => release.pluginId === entry.pluginId && release.releaseId === entry.releaseId,
      ),
  );
  const has = (...parts: ReadonlyArray<ComposerPart>) =>
    shown.some((entry) => entry.composerPart !== undefined && parts.includes(entry.composerPart));
  return {
    toolbar: has("toolbar"),
    editor: has("editor"),
    // Decorators, a replacement or a layout wrap the whole composer, which the page then draws.
    composer: has("decorator", "replacement", "layout"),
  };
}
