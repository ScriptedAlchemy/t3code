import {
  isPluginRuntimeKind,
  type PluginRuntimeContribution,
} from "@t3tools/client-runtime/pluginRuntime/contributions";

import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes";

type Routes = typeof PLUGIN_RUNTIME_ROUTES;
type FileKind = "view.contribution:file.preview.actions" | "view.contribution:file.preview";

/** One file contribution and the route its hosted kind opens, with that route's own params. */
export type FilePreviewActionEntry = {
  readonly [K in FileKind]: {
    readonly id: string;
    readonly title: string;
    readonly kind: K;
    readonly route: Routes[K];
    readonly params: ReactNavigation.RootParamList[Routes[K]];
  };
}[FileKind];

/**
 * The file contributions a saved workspace file offers, each opening the route that places its
 * hosted kind. Only contributions the runtime hosts as file contributions are offered.
 */
export function filePreviewActionEntries(input: {
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly relativePath: string;
  readonly line: number | null;
  readonly titleOf: (pluginId: string) => string | undefined;
}): ReadonlyArray<FilePreviewActionEntry> {
  const { environmentId, projectId, threadId, cwd } = input;
  const line = input.line === null ? {} : { line: String(input.line) };
  return input.contributions.flatMap((action): FilePreviewActionEntry[] => {
    const title = input.titleOf(action.pluginId) ?? action.pluginId;
    const { pluginId, releaseId } = action;
    if (isPluginRuntimeKind(action, "view.contribution:file.preview.actions"))
      return [
        {
          id: action.id,
          title,
          kind: "view.contribution:file.preview.actions",
          route: PLUGIN_RUNTIME_ROUTES["view.contribution:file.preview.actions"],
          params: {
            environmentId,
            projectId,
            threadId,
            cwd,
            path: input.relativePath,
            ...line,
            view: "file.preview.actions",
            contributionId: action.id,
            pluginId,
            releaseId,
            title,
          },
        },
      ];
    if (isPluginRuntimeKind(action, "view.contribution:file.preview"))
      return [
        {
          id: action.id,
          title,
          kind: "view.contribution:file.preview",
          route: PLUGIN_RUNTIME_ROUTES["view.contribution:file.preview"],
          params: {
            environmentId,
            projectId,
            threadId,
            cwd,
            path: input.relativePath,
            ...line,
            view: "file.preview",
            contributionId: action.id,
            pluginId,
            releaseId,
            title,
          },
        },
      ];
    return [];
  });
}
