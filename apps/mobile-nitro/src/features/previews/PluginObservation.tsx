import {
  agentPreviewPoint,
  pluginPreviewInput,
} from "@t3tools/client-runtime/state/pluginPreviews";
import type { PluginPreviewSession } from "@t3tools/contracts/pluginPreview";
import { Image, View } from "nitro-ui-renderer";
import { usePluginPreviewImage } from "../../state/pluginPreviews.ts";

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
}: {
  readonly session: PluginPreviewSession;
  readonly frame: NonNullable<ReturnType<typeof usePluginPreviewImage>["frame"]>;
  readonly aspect?: number;
}) {
  const ratio =
    aspect ?? Math.min(2, Math.max(0.5, frame.observation.width / frame.observation.height));
  const point = agentPreviewPoint(session, frame.observation, ratio);
  return (
    <View
      layout={
        aspect
          ? { flex: 1 }
          : session.agentView
            ? { width: "100%", aspectRatio: ratio, overflow: "hidden" }
            : { alignSelf: "stretch", height: 240 }
      }
    >
      <Image image={frame.image} resizeMode="contain" layout={{ width: "100%", height: "100%" }} />
      {point ? (
        <View
          layout={{
            position: "absolute",
            ...point,
            marginLeft: -6,
            marginTop: -6,
            width: 12,
            height: 12,
            borderWidth: 2,
          }}
          style={{ background: "#007aff", borderColor: "#ffffff", cornerRadius: 6 }}
          isUserInteractionEnabled={false}
        />
      ) : null}
    </View>
  );
}
