import {
  isPluginRuntimeKind,
  type PluginRuntimeContribution,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import { composesFilePreviewActions } from "@t3tools/client-runtime/pluginRuntime/filePreviewActions";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { DetailRoutes } from "../../routes.ts";
import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes.ts";

type Routes = typeof PLUGIN_RUNTIME_ROUTES;
type FileKind =
  | "view.contribution:file.preview.actions"
  | "view.contribution:file.preview"
  /** The file's actions, composed with the views that wrap or replace them. */
  | "view.decorator:file.preview.actions";

/** One file contribution and the route its hosted kind opens, with that route's own params. */
export type FilePreviewActionEntry = {
  readonly [K in FileKind]: {
    readonly id: string;
    readonly title: string;
    readonly kind: K;
    readonly route: Routes[K];
    readonly params: DetailRoutes[Routes[K]];
  };
}[FileKind];

/**
 * The file contributions a saved workspace file offers, each opening the route that places its
 * hosted kind. Only contributions the runtime hosts as file contributions are offered.
 */
export function filePreviewActionEntries(input: {
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  readonly threadRef: ScopedThreadRef;
  readonly path: string;
  readonly line: number | undefined;
  readonly titleOf: (pluginId: string) => string | undefined;
  /** The extra entry's title when views wrap or replace the actions, which it opens together. */
  readonly composedTitle: string;
}): ReadonlyArray<FilePreviewActionEntry> {
  const { environmentId, threadId } = input.threadRef;
  const line = input.line === undefined ? {} : { line: input.line };
  // Views that wrap or replace the actions add one entry opening them together. Each action keeps
  // its own entry too: this list cannot tell which replacement is selected or still runs, and web
  // draws every action whether or not a replacement does, so a composition that refuses to draw
  // never takes the actions with it.
  const composed = composesFilePreviewActions(input.contributions);
  const composedEntry: FilePreviewActionEntry[] = composed
    ? [
        {
          id: "file-action:file.preview.actions",
          title: input.composedTitle,
          kind: "view.decorator:file.preview.actions",
          route: PLUGIN_RUNTIME_ROUTES["view.decorator:file.preview.actions"],
          params: {
            environmentId,
            threadId,
            path: input.path,
            ...line,
            view: "file.preview.actions",
            composed: true,
            contributionTitle: input.composedTitle,
          },
        },
      ]
    : [];
  return composedEntry.concat(
    input.contributions.flatMap((action): FilePreviewActionEntry[] => {
      const title = input.titleOf(action.pluginId) ?? action.pluginId;
      const id = `file-action:${action.id}`;
      const { pluginId, releaseId } = action;
      if (isPluginRuntimeKind(action, "view.contribution:file.preview.actions"))
        return [
          {
            id,
            title,
            kind: "view.contribution:file.preview.actions",
            route: PLUGIN_RUNTIME_ROUTES["view.contribution:file.preview.actions"],
            params: {
              environmentId,
              threadId,
              path: input.path,
              ...line,
              view: "file.preview.actions",
              contributionId: action.id,
              pluginId,
              releaseId,
              contributionTitle: title,
            },
          },
        ];
      if (isPluginRuntimeKind(action, "view.contribution:file.preview"))
        return [
          {
            id,
            title,
            kind: "view.contribution:file.preview",
            route: PLUGIN_RUNTIME_ROUTES["view.contribution:file.preview"],
            params: {
              environmentId,
              threadId,
              path: input.path,
              ...line,
              view: "file.preview",
              contributionId: action.id,
              pluginId,
              releaseId,
              contributionTitle: title,
            },
          },
        ];
      return [];
    }),
  );
}
