import type { ComposerSurfaceMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type {
  ComposerUiRegistry,
  ComposerUiRegistrySnapshot,
} from "@t3tools/plugin-api/ui-registry";

export type RegistryPart = "toolbar" | "editor" | "decorators" | "replacement" | "layout";

/**
 * The registry as one part of this mount may draw it: only the admitted releases' contributions,
 * and only of the parts named. Each nested surface of the page gets its own view, so a toolbar
 * draws once and a decorator never wraps the editor alone.
 */
export function admittedComposerParts(
  registry: ComposerUiRegistry,
  admittedReleases: ComposerSurfaceMount["admitted"],
  parts: ReadonlyArray<RegistryPart>,
): ComposerUiRegistry {
  const admitted = (entry: { readonly pluginId: string; readonly releaseId: string }) =>
    admittedReleases.some(
      (release) => release.pluginId === entry.pluginId && release.releaseId === entry.releaseId,
    );
  const keep = <A>(part: RegistryPart, value: A, empty: A) =>
    parts.includes(part) ? value : empty;
  const one = <E extends { readonly pluginId: string; readonly releaseId: string }>(
    entry: E | null,
  ) => (entry !== null && admitted(entry) ? entry : null);
  let source: ComposerUiRegistrySnapshot | null = null;
  let view: ComposerUiRegistrySnapshot | null = null;
  const getSnapshot = () => {
    const next = registry.getSnapshot();
    if (next !== source || view === null) {
      source = next;
      view = Object.freeze({
        ...next,
        toolbar: keep("toolbar", next.toolbar.filter(admitted), []),
        editor: keep("editor", one(next.editor), null),
        decorators: keep("decorators", next.decorators.filter(admitted), []),
        replacement: keep("replacement", one(next.replacement), null),
        layout: keep("layout", one(next.layout), null),
      });
    }
    return view;
  };
  return Object.freeze({ ...registry, getSnapshot });
}

/** Which registry parts each mounted composer part draws first. */
export const MOUNT_PARTS: {
  readonly [P in ComposerSurfaceMount["part"]]: ReadonlyArray<RegistryPart>;
} = {
  toolbar: ["toolbar"],
  editor: ["editor"],
  composer: ["decorators", "replacement", "layout"],
};
