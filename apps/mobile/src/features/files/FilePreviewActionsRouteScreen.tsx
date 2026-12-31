import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  filePreviewActionsHandlers,
  filePreviewActionsScreen,
} from "@t3tools/client-runtime/pluginRuntime/filePreviewActions";
import type { FileViewSurface } from "@t3tools/client-runtime/pluginRuntime/viewPlacements";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { invokeFeature } from "../plugins/useFeatureBridge";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { filePreviewActionsRead } from "./filePreviewActionsRead";

type Params = {
  readonly environmentId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly path: string;
  readonly line?: string;
  readonly view: FileViewSurface;
  readonly contributionId: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly title: string;
};

/** A plugin's actions for a saved file, such as TraceDecay's callers and tests, over this file. */
export function FilePreviewActionsRouteScreen({ route }: StaticScreenProps<Params>) {
  const { params } = route;
  const gt = useGT();
  const navigation = useNavigation();
  const environmentId = EnvironmentId.make(params.environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = AsyncResult.getOrElse(
    useAtomValue(environmentSession.sessionStateAtom(environmentId)),
    () => null,
  );
  const fileQuery = useEnvironmentQuery(
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: params.cwd, relativePath: params.path },
    }),
  );
  // A cached read may predate the file's latest save, so the actions wait for a read of their own.
  const [requested, setRequested] = useState(false);
  const reread = useEffectEvent(() => {
    fileQuery.refresh();
    setRequested(true);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync, react/set-state-in-effect -- reads the file again when the actions open and marks that read as the screen's own, so an earlier answer never mounts
  useEffect(() => reread(), []);
  const read = filePreviewActionsRead(fileQuery, requested);
  const state = filePreviewActionsScreen({
    view: params.view,
    config,
    scope: {
      environmentId: params.environmentId,
      projectId: params.projectId,
      threadId: params.threadId,
    },
    contribution: {
      id: params.contributionId,
      pluginId: params.pluginId,
      releaseId: params.releaseId,
    },
    read,
    initialLine: params.line === undefined ? null : Number.parseInt(params.line, 10),
    session,
  });
  const feature = state.status === "mounted" ? (state.mount.feature ?? null) : null;

  const notice =
    state.status === "not-running"
      ? gt`${params.title} isn't running on this environment.`
      : state.status === "failed"
        ? state.message
        : state.status === "too-large"
          ? gt`This file is too large for ${params.title}. It opens files up to ${Math.floor(state.limit / 1024)} KB.`
          : state.status === "unavailable"
            ? gt`${params.title} can't open this file because it is outside the workspace.`
            : null;
  return (
    <View className="flex-1 bg-screen">
      <AppBar title={params.title} onBack={() => navigation.goBack()} />
      {notice !== null ? (
        <View className="flex-1 items-center justify-center p-6">
          <AppText className="text-center text-base text-foreground-muted">{notice}</AppText>
        </View>
      ) : state.status === "mounted" ? (
        <PluginRuntimeView
          key={state.key}
          environmentId={environmentId}
          mount={state.mount}
          handlers={filePreviewActionsHandlers({ feature: () => feature, invoke: invokeFeature })}
          label={params.title}
        />
      ) : null}
    </View>
  );
}
