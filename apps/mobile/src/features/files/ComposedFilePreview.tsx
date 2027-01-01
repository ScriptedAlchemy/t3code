import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import { isPluginRuntimeKind } from "@t3tools/client-runtime/pluginRuntime/contributions";
import { filePreviewComposition } from "@t3tools/client-runtime/pluginRuntime/filePreview";
import type { FilePreviewActionsFile } from "@t3tools/client-runtime/pluginRuntime/filePreviewActions";
import type { FilePreviewQuoteRange } from "@t3tools/client-runtime/pluginRuntime/filePreviewQuote";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { useFeatureBridge } from "../plugins/useFeatureBridge";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";

/**
 * A saved file inside the plugin views that decorate or replace its preview, drawn by the runtime
 * page over web's source viewer. Null keeps the native preview: no such view, no grant, a file
 * read in part or too large, or a page that failed to load.
 */
export function useComposedFilePreview(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: { readonly projectId: string; readonly threadId: string } | null;
  readonly file: FilePreviewActionsFile | null;
  readonly initialLine: number | null;
  /** Whether the native viewer would quote this file's lines, and how it quotes them. */
  readonly canQuote: boolean;
  readonly onQuote: (range: FilePreviewQuoteRange) => void;
}): ReactNode {
  const gt = useGT();
  const { environmentId, thread } = input;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = AsyncResult.getOrElse(
    useAtomValue(environmentSession.sessionStateAtom(environmentId)),
    () => null,
  );
  const contributions = usePluginRuntimeContributions(environmentId, "view").filter((view) =>
    isPluginRuntimeKind(view, "view.decorator:file.preview", "view.replacement:file.preview"),
  );
  const scope =
    thread === null
      ? null
      : {
          environmentId: String(environmentId),
          projectId: thread.projectId,
          threadId: thread.threadId,
        };
  const admitted = admittedRuntimeReleases(config, environmentId).filter(({ pluginId }) =>
    contributions.some((view) => view.pluginId === pluginId),
  );
  const bridge = useFeatureBridge(admitted.length === 0 ? null : scope, admitted);
  const composition = filePreviewComposition({
    config,
    scope,
    contributions,
    file: input.file,
    initialLine: input.initialLine,
    session,
    feature: bridge.context ?? null,
    canQuote: input.canQuote,
  });
  // A page that fails keeps the native preview until the file, release or grant changes.
  const [failed, setFailed] = useState<string | null>(null);
  if (composition.status !== "composed" || failed === composition.key) return null;
  const { key } = composition;
  return (
    <PluginRuntimeView
      key={key}
      environmentId={environmentId}
      mount={composition.mount}
      handlers={bridge.handlers}
      label={gt`File preview`}
      onFailed={() => setFailed(key)}
      onQuote={input.onQuote}
    />
  );
}
