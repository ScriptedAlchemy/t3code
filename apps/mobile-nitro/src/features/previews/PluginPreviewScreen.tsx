import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PluginPreviewSession } from "@t3tools/contracts/pluginPreview";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Image, ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { useInspectorPane } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  pluginPreviewEnvironment,
  usePluginPreviewImage,
  usePluginPreviewSessions,
} from "../../state/pluginPreviews.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";

export function PluginPreviewScreen(props?: {
  readonly inspector?: DetailRoutes["ThreadPluginPreview"];
}) {
  const params = useRoute().params as DetailRoutes["ThreadPluginPreview"];
  const { environmentId, threadId } = props?.inspector ?? params;
  const sessions = usePluginPreviewSessions(environmentId, threadId);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const pane = useInspectorPane();
  const m = useMessages();
  const theme = useTheme();
  return (
    <ScrollView layout={{ flex: 1 }}>
      <ScrollViewContent layout={{ padding: 16, gap: 12 }}>
        {sessions.length === 0 ? (
          <Text color={theme.muted}>{m(msg("No preview sessions in this thread."))}</Text>
        ) : (
          sessions.map((session) => (
            <PluginPreviewCard
              key={`${session.sessionId}:${session.incarnation}`}
              session={session}
              visible={focused && foreground && (pane?.active ?? true)}
            />
          ))
        )}
      </ScrollViewContent>
    </ScrollView>
  );
}

function PluginPreviewCard({
  session,
  visible,
}: {
  readonly session: PluginPreviewSession;
  readonly visible: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environmentId, threadId } = session.scope;
  const input = {
    environmentId,
    threadId,
    sessionId: session.sessionId,
    incarnation: session.incarnation,
  };
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const { frame, status } = usePluginPreviewImage(visible ? input : null);
  const canStop = useAtomValue(pluginPreviewEnvironment.stop.permissionAtom(environmentId));
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    await runAtomCommand(appAtomRegistry, pluginPreviewEnvironment.stop, { environmentId, input });
    setStopping(false);
  };
  const label =
    status === "ended"
      ? m(msg("Session ended"))
      : status === "forbidden"
        ? m(msg("Preview access denied"))
        : status === "disconnected"
          ? m(msg("Preview disconnected"))
          : status === "capture-failed"
            ? m(msg("Unable to display preview"))
            : frame === null
              ? m(msg("Connecting..."))
              : m(msg("Current observation"));
  return (
    <View layout={{ padding: 12, gap: 8 }} style={{ background: theme.subtle, cornerRadius: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1, gap: 4 }}>
          <Text color={theme.foreground} fontWeight="medium">
            {session.target.title}
          </Text>
          <Text color={theme.muted}>
            {[session.previewTitle, presentation?.entry.target.label].filter(Boolean).join(" · ")}
          </Text>
          <Text color={theme.muted}>{label}</Text>
        </View>
        <Button
          label={m(msg({ context: "ends a preview session" })`Stop`)}
          tone="danger"
          disabled={!canStop || stopping}
          onPress={() => void stop()}
        />
      </View>
      {frame === null ? null : (
        <Image
          image={frame.image}
          resizeMode="contain"
          layout={{ alignSelf: "stretch", height: 240 }}
        />
      )}
    </View>
  );
}
