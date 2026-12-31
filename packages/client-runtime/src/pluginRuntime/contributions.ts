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
  readonly surface: PluginRuntimeSurface;
  readonly title: string;
  readonly order: number;
}

/** The contributions of the enabled browser releases a server serves, by the surface that hosts them. */
export function pluginRuntimeContributions(
  selection: unknown,
): ReadonlyArray<PluginRuntimeContribution> {
  const { plugins } = decodeSelection(selection);
  return plugins
    .flatMap(({ enabled, release }) =>
      enabled
        ? release.contributions.flatMap((contribution) =>
            contribution.kind === "pull-request.code-view"
              ? [
                  {
                    id: `${release.pluginId}/${contribution.localId}`,
                    pluginId: release.pluginId,
                    surface: contribution.kind,
                    title: contribution.label,
                    order: contribution.order,
                  },
                ]
              : [],
          )
        : [],
    )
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
