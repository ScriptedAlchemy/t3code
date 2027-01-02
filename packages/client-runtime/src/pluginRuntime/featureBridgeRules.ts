// This file imports only other rule files, so a TLA-ts model can check these functions.
import { ownedBy } from "./searchRules.ts";

interface Release {
  readonly pluginId: string;
  readonly releaseId: string;
}

interface CallerFeature {
  readonly canOperate: boolean;
  /** The releases the host admitted for this mount's scope. */
  readonly config?: { readonly featurePlugins?: ReadonlyArray<Release> | undefined } | undefined;
}

/** What the host knows about a mounted page when it authorizes a feature call. */
export type FeatureCallerMount =
  | {
      readonly surface:
        | "navigation.page"
        | "settings.page"
        | "workspace.panel"
        | "screen.view"
        | "pull-request.code-view";
      readonly contributionId: string;
      readonly feature?: CallerFeature | undefined;
    }
  | {
      readonly surface: "view";
      /** The one contribution the user opened; absent on a host view's strip of several plugins. */
      readonly selection?: Release | undefined;
      readonly feature?: CallerFeature | undefined;
    }
  /** A search, or a send's context codecs: each reads only as a release it was admitted for. */
  | {
      readonly surface: "search.source" | "composer.context";
      readonly admitted: ReadonlyArray<Release>;
    }
  /** A file preview or its actions listing several plugins' views; it reads only for those. */
  | {
      readonly surface: "file.preview" | "file.preview.actions";
      readonly views: ReadonlyArray<Release>;
      readonly feature?: CallerFeature | undefined;
    }
  | { readonly surface: string };

/**
 * Whether `identity` is the one plugin the host opened this mount for, or null when the mount
 * renders several plugins' code in one page and so cannot tell which of them is calling.
 */
function boundTo(mount: FeatureCallerMount, identity: Release): boolean | null {
  if (
    (mount.surface === "navigation.page" ||
      mount.surface === "settings.page" ||
      mount.surface === "workspace.panel" ||
      mount.surface === "screen.view" ||
      mount.surface === "pull-request.code-view") &&
    "contributionId" in mount
  )
    return ownedBy(mount.contributionId, identity.pluginId);
  if (mount.surface === "view" && "selection" in mount && mount.selection !== undefined)
    return (
      mount.selection.pluginId === identity.pluginId &&
      mount.selection.releaseId === identity.releaseId
    );
  return null;
}

/**
 * Whether a mounted page may call a feature method as `identity`. A command acts as exactly the
 * admitted release the mount was opened for, with the operate grant; a page shared by several
 * plugins never sends one, since any of them could name another.
 */
export function mayCallFeature(
  mount: FeatureCallerMount,
  identity: Release,
  kind: "read" | "command",
): boolean {
  if (
    (mount.surface === "search.source" || mount.surface === "composer.context") &&
    "admitted" in mount
  )
    return (
      kind === "read" &&
      mount.admitted.some(
        (release) =>
          release.pluginId === identity.pluginId && release.releaseId === identity.releaseId,
      )
    );
  if (!("feature" in mount) || mount.feature === undefined) return false;
  if (
    (mount.surface === "file.preview" || mount.surface === "file.preview.actions") &&
    "views" in mount
  )
    return (
      kind === "read" &&
      mount.views.some(
        (view) => view.pluginId === identity.pluginId && view.releaseId === identity.releaseId,
      )
    );
  const bound = boundTo(mount, identity);
  // A code view is one plugin's page over a review: it reads, as it commands, only as that plugin.
  if (mount.surface === "pull-request.code-view" && kind === "read") return bound === true;
  // A workspace panel or a screen view, like a page, reads only as its own plugin.
  const readsAsOwnPlugin =
    mount.surface === "navigation.page" ||
    mount.surface === "workspace.panel" ||
    mount.surface === "screen.view";
  if (kind === "read")
    return readsAsOwnPlugin
      ? bound === true
      : mount.surface === "view" || mount.surface === "settings.page";
  if (!mount.feature.canOperate) return false;
  if (bound !== true) return false;
  return (mount.feature.config?.featurePlugins ?? []).some(
    (release) => release.pluginId === identity.pluginId && release.releaseId === identity.releaseId,
  );
}

/** What the host now admits for a running watch: the release generation, or why it refuses. */
export type WatchAdmission =
  | { readonly available: true; readonly generation: string }
  | {
      readonly available: false;
      readonly code: "unavailable" | "incompatible" | "invalid-scope" | "forbidden";
    };

/**
 * Why a running watch must end before its next frame reaches the page, or null while the host
 * still admits it as it started. A replaced release is `incompatible`; a withdrawn release, a lost
 * grant or a lost context keeps the host's own reason.
 */
export function watchRevoked(
  startedOn: string,
  now: WatchAdmission | null,
): Extract<WatchAdmission, { readonly available: false }>["code"] | null {
  if (now === null) return "unavailable";
  if (!now.available) return now.code;
  return now.generation === startedOn ? null : "incompatible";
}
