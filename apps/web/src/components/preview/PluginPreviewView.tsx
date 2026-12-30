import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { agentPreviewPoint } from "@t3tools/client-runtime/state/pluginPreviews";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PluginPreviewHandle } from "@t3tools/contracts/pluginPreview";
import { useState } from "react";
import { T, useGT } from "gt-react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentLabel } from "../../state/environments";
import {
  pluginPreviewEnvironment,
  usePluginPreviewImage,
  usePluginPreviewSession,
  usePluginPreviewSessions,
} from "../../state/pluginPreviews";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatFullTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { AgentCursorMark } from "./AgentBrowserCursor";

export function PluginPreviewView({
  threadRef,
  target,
  visible,
  compact = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly target: PluginPreviewHandle;
  readonly visible: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const session = usePluginPreviewSession(threadRef, target);
  const settings = useEnvironmentSettings(threadRef.environmentId);
  const canStop = useEnvironmentScope(threadRef.environmentId, AuthPreviewOperateScope);
  const environmentLabel = useEnvironmentLabel(threadRef.environmentId);
  const [paused, setPaused] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const stop = useAtomCommand(pluginPreviewEnvironment.stop);
  const image = usePluginPreviewImage(
    threadRef,
    target,
    visible &&
      !paused &&
      session?.status === "active" &&
      (!session.agentView || !!session.observation),
  );
  const point = agentPreviewPoint(session, image.observation);
  const status =
    session?.status === "ended" || image.status === "ended"
      ? gt`Session ended`
      : session === null || session?.status === "unavailable"
        ? gt`Preview unavailable`
        : paused
          ? gt`Viewing paused`
          : image.status === "forbidden"
            ? gt`Preview access denied`
            : image.status === "capture-failed"
              ? gt`Unable to capture preview`
              : image.status === "disconnected"
                ? image.url === null
                  ? gt`Preview disconnected`
                  : gt`Disconnected: last known image`
                : image.url !== null && image.url === failedUrl
                  ? gt`Unable to display preview`
                  : image.observation === null
                    ? gt`Connecting...`
                    : gt`Current observation`;
  const stopSession = async () => {
    setStopping(true);
    await stop({
      environmentId: threadRef.environmentId,
      input: {
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        sessionId: target.sessionId,
        incarnation: target.incarnation,
      },
    });
    setStopping(false);
  };
  return (
    <section
      aria-label={session?.target.title ?? gt`Plugin preview`}
      className="flex size-full min-h-0 flex-col bg-background"
    >
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/30 [container-type:size]">
        {image.url !== null && image.url !== failedUrl && image.observation ? (
          <div
            className="relative"
            style={{
              width: `min(100cqw, ${(100 * image.observation.width) / image.observation.height}cqh)`,
              aspectRatio: image.observation.width / image.observation.height,
            }}
          >
            <img
              src={image.url}
              alt={session?.target.title ?? gt`Preview`}
              className="size-full object-contain"
              onError={() => setFailedUrl(image.url)}
            />
            {point && (
              <div className="pointer-events-none absolute" style={point}>
                <AgentCursorMark
                  phase="click"
                  controller="agent"
                  sequence={image.observation.sequence}
                  left={0}
                  top={0}
                />
              </div>
            )}
          </div>
        ) : (
          <p className="px-4 text-center text-xs text-muted-foreground">{status}</p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t px-2 py-1.5">
        <div className="min-w-0 flex-1 text-xs">
          <div className="truncate font-medium">
            {[session?.previewTitle ?? gt`Plugin preview`, environmentLabel, session?.target.title]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {!compact && (
            <div className="text-muted-foreground" role="status">
              {status}
              {image.observation
                ? ` · ${formatFullTimestamp(image.observation.capturedAt, settings.timestampFormat)}`
                : ""}
            </div>
          )}
        </div>
        {!compact && (
          <Button
            size="xs"
            variant="ghost"
            disabled={session?.status !== "active"}
            onClick={() => setPaused(!paused)}
          >
            {paused ? gt`Resume viewing` : gt`Pause viewing`}
          </Button>
        )}
        <Button
          size="xs"
          variant="outline"
          disabled={!canStop || stopping || session == null || session.status === "ended"}
          onClick={() => void stopSession()}
        >
          {gt`Stop`}
        </Button>
      </div>
    </section>
  );
}

export function PluginPreviewPanel({
  threadRef,
  ownerThreadId,
  target,
  visible,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly ownerThreadId?: ThreadId | undefined;
  readonly target: PluginPreviewHandle | null;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const ownerRef = scopeThreadRef(threadRef.environmentId, ownerThreadId ?? threadRef.threadId);
  const sessions = usePluginPreviewSessions(ownerRef);
  const environmentLabel = useEnvironmentLabel(threadRef.environmentId);
  if (target !== null)
    return (
      <PluginPreviewView
        key={`${target.sessionId}:${target.incarnation}`}
        threadRef={ownerRef}
        target={target}
        visible={visible}
      />
    );
  return (
    <section
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4"
      aria-label={gt`Preview sessions`}
    >
      <h2 className="text-sm font-medium">
        <T>Preview sessions</T>
      </h2>
      {sessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No preview sessions in this thread.</T>
        </p>
      ) : (
        sessions.map((session) => (
          <div
            key={`${session.sessionId}:${session.incarnation}`}
            className="flex items-center gap-3 rounded-lg border p-3"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{session.target.title}</div>
              <div className="text-xs text-muted-foreground">
                {[session.previewTitle, environmentLabel].filter(Boolean).join(" · ")}
              </div>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                useRightPanelStore
                  .getState()
                  .openPluginPreview(
                    threadRef,
                    session,
                    session.target.title,
                    false,
                    ownerRef.threadId,
                  )
              }
            >
              <T>View</T>
            </Button>
          </div>
        ))
      )}
    </section>
  );
}
