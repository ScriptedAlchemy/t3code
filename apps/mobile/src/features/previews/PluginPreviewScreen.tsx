import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginPreviewSession } from "@t3tools/contracts/pluginPreview";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { useAppForeground } from "../../lib/appState";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import {
  pluginPreviewEnvironment,
  usePluginPreviewImage,
  usePluginPreviewSessions,
} from "../../state/pluginPreviews";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { PluginPreviewFrame } from "./PluginPreviewFrame";

type PluginPreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
}>;

export function PluginPreviewRouteScreen({ route }: PluginPreviewRouteScreenProps) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  const isBlankLink = environmentId.trim().length === 0 || threadId.trim().length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops a deep-linked route with a blank environment or thread off the navigator
  useEffect(() => {
    if (isBlankLink) onClose();
  }, [isBlankLink, onClose]);
  if (isBlankLink) return null;
  return (
    <PluginPreviewScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      onClose={onClose}
    />
  );
}

export function PluginPreviewScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
  readonly onMaximize?: () => void;
}) {
  const { environmentId, threadId, onMaximize } = props;
  const gt = useGT();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const barOverlap = useBarOverlap();
  const sessions = usePluginPreviewSessions(environmentId, threadId);
  return (
    <View className="flex-1 bg-screen">
      {onMaximize ? (
        // In a pane the content sits below the pane's bar, which it otherwise slides under.
        <View className="self-end px-4" style={{ paddingTop: Math.max(barOverlap, 12) }}>
          <Button label={gt`Expand`} tone="secondary" onPress={onMaximize} />
        </View>
      ) : (
        <AppBar
          leading={
            <SheetCloseButton
              accessibilityLabel={gt`Close preview sessions`}
              onClose={props.onClose}
            />
          }
          title={gt({ context: "screen title" })`Preview sessions`}
        />
      )}
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior={onMaximize ? "never" : "automatic"}
        contentContainerClassName="p-4"
      >
        {sessions.length === 0 ? (
          <AppText className="text-center text-sm text-foreground-muted">
            {gt`No preview sessions in this thread.`}
          </AppText>
        ) : (
          <View className="gap-3">
            {sessions.map((session) => (
              <PluginPreviewCard
                key={`${session.sessionId}:${session.incarnation}`}
                environmentId={environmentId}
                session={session}
                visible={focused && foreground}
              />
            ))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function PluginPreviewCard(props: {
  readonly environmentId: EnvironmentId;
  readonly session: PluginPreviewSession;
  readonly visible: boolean;
}) {
  const { environmentId, session } = props;
  const gt = useGT();
  const messages = useMessages();
  const canStop = useAtomValue(pluginPreviewEnvironment.stop.permissionAtom(environmentId));
  const stop = useAtomCommand(pluginPreviewEnvironment.stop);
  const [stopping, setStopping] = useState(false);
  const [failedMediaId, setFailedMediaId] = useState<string | null>(null);
  const { presentation } = useEnvironmentPresentation(environmentId);
  const input = {
    environmentId,
    threadId: session.scope.threadId,
    sessionId: session.sessionId,
    incarnation: session.incarnation,
  };
  const preview = usePluginPreviewImage(props.visible ? input : null);
  const image = preview.frame;
  const failed = image !== null && image.observation.mediaId === failedMediaId;

  const stopSession = async () => {
    setStopping(true);
    await stop({ environmentId, input });
    setStopping(false);
  };

  const status =
    preview.status === "ended"
      ? gt`Session ended`
      : preview.status === "forbidden"
        ? gt`Preview access denied`
        : preview.status === "disconnected"
          ? gt`Preview disconnected`
          : preview.status === "capture-failed" || failed
            ? gt`Unable to display preview`
            : image === null
              ? gt`Connecting...`
              : gt`Current observation`;

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3">
      <View className="flex-row items-start gap-3">
        <View className="min-w-0 flex-1">
          <AppText numberOfLines={1} className="font-t3-medium text-sm text-foreground">
            {session.target.title}
          </AppText>
          <AppText numberOfLines={1} className="text-xs text-foreground-muted">
            {[session.previewTitle, presentation?.entry.target.label].filter(Boolean).join(" · ")}
          </AppText>
          <AppText className="text-xs text-foreground-muted" role="status">
            {status}
            {preview.frame
              ? ` · ${formatCompactRelativeTime(preview.frame.observation.capturedAt, messages)}`
              : ""}
          </AppText>
        </View>
        <Button
          label={gt({ context: "ends a preview session" })`Stop`}
          tone="danger"
          disabled={!canStop || stopping}
          onPress={() => void stopSession()}
        />
      </View>
      {image !== null && !failed ? (
        <View className="aspect-video w-full overflow-hidden rounded-lg bg-subtle">
          <PluginPreviewFrame
            title={session.target.title}
            uri={image.image}
            mediaId={image.observation.mediaId}
            onError={() => setFailedMediaId(image.observation.mediaId)}
          />
        </View>
      ) : null}
    </View>
  );
}
