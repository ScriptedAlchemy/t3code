import {
  agentPreviewPoint,
  pluginPreviewInput,
} from "@t3tools/client-runtime/state/pluginPreviews";
import type { PluginPreviewSession } from "@t3tools/contracts/pluginPreview";
import { View } from "react-native";
import { usePluginPreviewImage } from "../../state/pluginPreviews";
import { PluginPreviewFrame } from "./PluginPreviewFrame";

export function FloatingPluginFrame({
  session,
  aspect,
}: {
  readonly session: PluginPreviewSession;
  readonly aspect: number;
}) {
  const { frame } = usePluginPreviewImage(pluginPreviewInput(session));
  return frame && <PluginObservation session={session} frame={frame} aspect={aspect} />;
}

export function PluginObservation({
  session,
  frame,
  aspect,
  onError,
}: {
  readonly session: PluginPreviewSession;
  readonly frame: NonNullable<ReturnType<typeof usePluginPreviewImage>["frame"]>;
  readonly aspect: number;
  readonly onError?: () => void;
}) {
  const point = agentPreviewPoint(session, frame.observation, aspect);
  return (
    <>
      <PluginPreviewFrame
        title={session.target.title}
        uri={frame.image}
        mediaId={frame.observation.mediaId}
        onError={onError}
      />
      {point ? (
        <View
          pointerEvents="none"
          className="absolute -ml-1.5 -mt-1.5 size-3 rounded-full border-2 border-white bg-blue-500"
          style={point}
        />
      ) : null}
    </>
  );
}
