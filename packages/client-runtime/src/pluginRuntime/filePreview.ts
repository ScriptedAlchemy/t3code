import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
  type SessionGrantInput,
} from "@t3tools/contracts/auth";
import type { ServerConfig } from "@t3tools/contracts/server";

import { featureContributionGeneration } from "./admission.ts";
import { isPluginRuntimeKind, type PluginRuntimeContribution } from "./contributions.ts";
import type { FeatureBridgeContext } from "./featureBridge.ts";
import { filePreviewActionsInput, type FilePreviewActionsFile } from "./filePreviewActions.ts";
import type { FilePreviewMount } from "./protocol.ts";

/**
 * How a client shows a saved workspace file: its own native preview, or the runtime page with web's
 * source viewer inside the plugin views that decorate or replace it.
 */
export type FilePreviewComposition =
  | { readonly status: "native" }
  | { readonly status: "composed"; readonly mount: FilePreviewMount; readonly key: string };

const NATIVE = { status: "native" } as const;

/**
 * Composes a file's preview only as the web host would: a thread's checkout file read whole by a
 * session that may read files and threads, with a decorator or replacement from a release this
 * environment runs exactly. Anything else keeps the native preview.
 */
export function filePreviewComposition(input: {
  readonly config: Pick<ServerConfig, "environment" | "featurePlugins"> | null | undefined;
  readonly scope: FilePreviewMount["scope"] | null;
  readonly contributions: ReadonlyArray<PluginRuntimeContribution>;
  readonly file: FilePreviewActionsFile | null;
  readonly initialLine: number | null;
  readonly session: SessionGrantInput | null;
  readonly feature: FeatureBridgeContext | null;
  /** Whether the client's native viewer would quote lines of this file into its composer. */
  readonly canQuote: boolean;
}): FilePreviewComposition {
  const { config, scope, file, session } = input;
  if (scope === null || file === null || session === null) return NATIVE;
  if (
    !sessionGrantsScope(session, AuthFilesystemReadScope) ||
    !sessionGrantsScope(session, AuthOrchestrationReadScope)
  )
    return NATIVE;
  const views = input.contributions.flatMap((contribution) =>
    isPluginRuntimeKind(
      contribution,
      "view.decorator:file.preview",
      "view.replacement:file.preview",
    ) && featureContributionGeneration(config, scope.environmentId, contribution) !== null
      ? [
          {
            contributionId: contribution.id,
            pluginId: contribution.pluginId,
            releaseId: contribution.releaseId,
          },
        ]
      : [],
  );
  if (views.length === 0) return NATIVE;
  // A file read in part, too large for a mount, or outside the checkout keeps the native preview,
  // as web keeps its own viewer for it.
  const read = filePreviewActionsInput(file, input.initialLine);
  if (read.status !== "ready") return NATIVE;
  const { path, text, initialLine } = read.data;
  return {
    status: "composed",
    mount: {
      surface: "file.preview",
      view: "file.preview",
      scope,
      data: { path, text, initialLine },
      views,
      canQuote: input.canQuote,
      ...(input.feature === null ? {} : { feature: input.feature }),
    },
    // A changed file, line, release, grant or quoting permission is a new page: the page reads
    // its mount once, so a link to another line of the same file must reopen it there.
    key: JSON.stringify([views, read.key, initialLine, input.feature, input.canQuote]),
  };
}
