import { Image } from "expo-image";

export function PluginPreviewFrame(props: {
  readonly uri: string;
  readonly mediaId: string;
  readonly title: string;
  readonly onError?: (() => void) | undefined;
}) {
  return (
    <Image
      accessible
      accessibilityRole="image"
      accessibilityLabel={props.title}
      source={{ uri: props.uri }}
      style={{ width: "100%", height: "100%" }}
      contentFit="contain"
      cachePolicy="none"
      recyclingKey={props.mediaId}
      onError={props.onError}
    />
  );
}
