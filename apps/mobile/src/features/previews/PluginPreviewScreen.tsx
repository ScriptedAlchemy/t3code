import { pluginPreviewFrameUrl } from "../../lib/pluginPreviewFrameUrl";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId, type PluginPreviewSession } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Image } from "expo-image";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { relativeTime } from "../../lib/time";
import {
  pluginPreviewEnvironment,
  pluginPreviewMediaAccessAtom,
  usePluginPreviewSessions,
} from "../../state/pluginPreviews";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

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

/**
 * The thread's shared plugin preview sessions: the latest image each one captured, with Stop.
 * Full screen, or in the inspector pane with `onMaximize`.
 */
export function PluginPreviewScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
  readonly onMaximize?: () => void;
}) {
  const { environmentId, threadId, onMaximize } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  // In a pane the list sits below the pane's bar, which content otherwise slides under.
  const barOverlap = useBarOverlap();
  const sessions = usePluginPreviewSessions(environmentId, threadId);
  return (
    <View className="flex-1 bg-screen" style={{ paddingTop: onMaximize ? 0 : insets.top }}>
      {onMaximize ? null : (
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
        style={{ marginTop: barOverlap }}
        contentContainerClassName="p-4"
      >
        {sessions.length === 0 ? (
          <EmptyState
            title={gt`No preview sessions in this thread.`}
            detail={gt`A plugin preview appears here while an agent shares one from this thread.`}
          />
        ) : (
          <View className="gap-3">
            {sessions.map((session) => (
              <PluginPreviewCard
                key={`${session.sessionId}:${session.incarnation}`}
                environmentId={environmentId}
                session={session}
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
}) {
  const { environmentId, session } = props;
  const gt = useGT();
  const { themeVariables } = useAppearancePreferences();
  const [viewer] = useState(() => `plugin-preview:${session.sessionId}:${session.incarnation}`);
  const access = useEnvironmentQuery(pluginPreviewMediaAccessAtom(environmentId)(viewer));
  const canStop = useAtomValue(pluginPreviewEnvironment.stop.permissionAtom(environmentId));
  const stop = useAtomCommand(pluginPreviewEnvironment.stop, { reportFailure: false });
  const [stopping, setStopping] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const active = session.status === "active";
  const url =
    active && access.data
      ? pluginPreviewFrameUrl(access.data, {
          environmentId,
          threadId: session.scope.threadId,
          sessionId: session.sessionId,
          incarnation: session.incarnation,
        })
      : null;
  // The server captures at most once a second per viewer; a new attempt is a new URL so the
  // image is fetched again rather than served from a cache.
  const source = url === null ? null : { uri: `${url}&t=${attempt}` };

  const stopSession = async () => {
    setStopping(true);
    await stop({
      environmentId,
      input: {
        environmentId,
        threadId: session.scope.threadId,
        sessionId: session.sessionId,
        incarnation: session.incarnation,
      },
    });
    setStopping(false);
  };

  const status = !active
    ? session.status === "ended"
      ? gt`Session ended`
      : gt`Preview unavailable`
    : access.error
      ? gt`Preview disconnected`
      : url === null
        ? gt`Connecting...`
        : failed
          ? gt`Unable to display preview`
          : gt`Current observation`;

  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-3">
      <View className="flex-row items-start gap-3">
        <View className="min-w-0 flex-1">
          <AppText numberOfLines={1} className="font-t3-medium text-sm text-foreground">
            {session.previewTitle}
          </AppText>
          <AppText numberOfLines={1} className="text-xs text-foreground-muted">
            {session.target.executionHostId} · {session.target.title}
          </AppText>
          <AppText className="text-xs text-foreground-muted" role="status">
            {status}
            {session.observation ? ` · ${relativeTime(session.observation.capturedAt)}` : ""}
          </AppText>
        </View>
        <Button
          label={gt({ context: "ends a preview session" })`Stop`}
          tone="danger"
          disabled={!canStop || stopping || !active}
          onPress={() => void stopSession()}
        />
      </View>
      <Pressable
        accessibilityRole="image"
        accessibilityLabel={session.target.title}
        className="aspect-video w-full items-center justify-center overflow-hidden rounded-lg bg-subtle"
        onPress={() => setAttempt((value) => value + 1)}
      >
        {source === null ? (
          access.error ? (
            <View className="items-center gap-2">
              <AppText className="text-center text-xs text-foreground-muted">
                {access.error}
              </AppText>
              <Button label={gt`Retry`} tone="secondary" onPress={access.refresh} />
            </View>
          ) : (
            <AppActivityIndicator color={themeVariables["--color-icon"]} />
          )
        ) : (
          <Image
            accessible={false}
            source={source}
            className="size-full"
            resizeMode="contain"
            cachePolicy="none"
            onLoad={() => setFailed(false)}
            onError={() => setFailed(true)}
          />
        )}
      </Pressable>
      {failed ? (
        <AppText className="text-xs text-foreground-muted">
          <T>Tap the image to retry.</T>
        </AppText>
      ) : null}
    </View>
  );
}
