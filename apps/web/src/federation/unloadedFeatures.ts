import {
  BrowserFeatureSelection,
  FEATURE_SELECTION_PATH,
} from "@t3tools/plugin-api/browser-selection";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

const decode = Schema.decodeUnknownSync(BrowserFeatureSelection);

/** The releases this page started with. It reads the server's list only once, before it renders. */
let loaded: ReadonlySet<string> = new Set();

export const featureKey = (plugin: { readonly pluginId: string; readonly releaseId: string }) =>
  `${plugin.pluginId}@${plugin.releaseId}`;

const enabledKeys = ({ plugins }: BrowserFeatureSelection) =>
  plugins.flatMap(({ enabled, release }) => (enabled ? [featureKey(release)] : []));

export function rememberLoadedFeatures(selection: BrowserFeatureSelection) {
  loaded = new Set(enabledKeys(selection));
}

/** Releases the server offers now that this page can only pick up by reloading. */
export async function readUnloadedFeatures(): Promise<ReadonlySet<string>> {
  try {
    const response = await fetch(FEATURE_SELECTION_PATH, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (
      response.status !== 200 ||
      !response.headers.get("content-type")?.startsWith("application/json")
    )
      return new Set();
    const offered = enabledKeys(decode(await response.json()));
    return new Set(offered.filter((key) => !loaded.has(key)));
  } catch {
    return new Set();
  }
}

/** Reads the list again for each new set of available plugins, named by their joined keys. */
export const unloadedFeaturesAtom = Atom.family((available: string) =>
  Atom.make(available ? Effect.promise(readUnloadedFeatures) : Effect.succeed(new Set<string>())),
);
