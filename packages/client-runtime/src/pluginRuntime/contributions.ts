import {
  BrowserFeatureSelection,
  FEATURE_SELECTION_PATH,
} from "@t3tools/plugin-api/browser-selection";
import * as Schema from "effect/Schema";

import type { PluginRuntimeSurface } from "./protocol.ts";

const decodeSelection = Schema.decodeUnknownSync(BrowserFeatureSelection);

export interface PluginRuntimeContribution {
  /** `<pluginId>/<localId>`, as the runtime's registry names it. */
  readonly id: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly surface: PluginRuntimeSurface;
  /** The host view a view contribution attaches to. */
  readonly view?: string;
  readonly title: string;
  readonly order: number;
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
          case "view.contribution":
          case "view.decorator":
          case "view.replacement":
            return [
              {
                ...base(contribution.localId, contribution.order),
                surface: "view",
                view: contribution.surface,
                title: contribution.localId,
              },
            ];
          default:
            return [];
        }
      });
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/** Reads the public selection the web app and the runtime page both compose. */
export async function readPluginRuntimeContributions(
  httpBaseUrl: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<PluginRuntimeContribution>> {
  const url = URL.parse(FEATURE_SELECTION_PATH, httpBaseUrl);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return [];
  // oxlint-disable-next-line effecttsgo/global-fetch -- read by native views outside Effect, like plugin visuals.
  const response = await fetch(url.href, {
    signal,
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
  if (response.status !== 200) return [];
  return pluginRuntimeContributions(await response.json());
}
