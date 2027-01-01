import { useAtomValue } from "@effect/atom-react";
import {
  filePreviewActionsComposedScreen,
  filePreviewActionsHandlers,
  filePreviewActionsScreen,
} from "@t3tools/client-runtime/pluginRuntime/filePreviewActions";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { invokeFeature } from "../plugins/useFeatureBridge.ts";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";
import { filePreviewActionsRead } from "./filePreviewActionsRead.ts";
import { useThreadWorkspace } from "./threadWorkspace.ts";

const IDLE_FILE_ATOM = Atom.make(AsyncResult.initial());
/**
 * A plugin's actions for a saved file, such as TraceDecay's callers and tests, over this file; or
 * every plugin's, composed with the views that wrap or replace them.
 */
export function FilePreviewActionsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["FilePreviewActions"];
  const { environmentId } = params;
  const [threadRef] = useState(() => ({ environmentId, threadId: params.threadId }));
  const { cwd, projectId } = useThreadWorkspace(threadRef);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = AsyncResult.getOrElse(
    useAtomValue(environmentSession.sessionStateAtom(environmentId)),
    () => null,
  );
  const fileAtom =
    cwd === null
      ? IDLE_FILE_ATOM
      : projectEnvironment.readFile({ environmentId, input: { cwd, relativePath: params.path } });
  const fileResult = useAtomValue(fileAtom);
  // A cached read may predate the file's latest save, so the actions wait for a read of their own.
  const [requested, setRequested] = useState<typeof fileAtom | null>(null);
  // Reads the file again when the actions open or the workspace resolves.
  useEffect(() => {
    if (fileAtom === IDLE_FILE_ATOM) return;
    appAtomRegistry.refresh(fileAtom);
    // oxlint-disable-next-line react/set-state-in-effect -- marks which read is the screen's own, so an earlier answer never mounts
    setRequested(fileAtom);
  }, [fileAtom]);
  const contributions = usePluginRuntimeContributions(environmentId, "view");
  const scope =
    projectId === null
      ? null
      : { environmentId, projectId: String(projectId), threadId: params.threadId };
  const read = filePreviewActionsRead(fileResult, requested === fileAtom, (cause) =>
    formatQueryError(cause, m),
  );
  const initialLine = params.line ?? null;
  const state =
    "composed" in params
      ? filePreviewActionsComposedScreen({
          config,
          scope,
          contributions,
          read,
          initialLine,
          session,
        })
      : filePreviewActionsScreen({
          view: params.view,
          config,
          scope,
          contribution: {
            id: params.contributionId,
            pluginId: params.pluginId,
            releaseId: params.releaseId,
          },
          read,
          initialLine,
          session,
        });
  const feature = state.status === "mounted" ? (state.mount.feature ?? null) : null;
  const title = params.contributionTitle;

  const body = (() => {
    switch (state.status) {
      case "not-running":
        return (
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg`${{ title }} isn't running on this environment.`)}
          />
        );
      case "failed":
        return (
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg("File unavailable"))}
            detail={state.message}
          />
        );
      case "too-large":
        return (
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg`This file is too large for ${{ title }}.`)}
            detail={m(msg`It opens files up to ${{ limit: Math.floor(state.limit / 1024) }} KB.`)}
          />
        );
      case "unavailable":
        return (
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(msg`${{ title }} can't open this file because it is outside the workspace.`)}
          />
        );
      case "too-many-views":
        return (
          <ListMessage
            icon="exclamationmark.triangle"
            title={m(
              msg`${{ count: state.count }} plugin views wrap this file's actions, more than the ${{ limit: state.limit }} that can open together.`,
            )}
          />
        );
      case "loading":
        return <ListMessage icon="ellipsis" title={m(msg("Loading file..."))} />;
      case "mounted":
        return (
          <PluginRuntimeView
            key={state.key}
            environmentId={environmentId}
            mount={state.mount}
            handlers={filePreviewActionsHandlers({ feature: () => feature, invoke: invokeFeature })}
            label={title}
          />
        );
    }
  })();

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: title }} />
      {body}
    </View>
  );
}
