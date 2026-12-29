import { useEffect, useState } from "react";
import { Image, View } from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";

import { isInlineSvgDataUrl } from "./dataImageUri.ts";
import { Icon } from "./Icon.tsx";
import { imageLoaderFor, svgImageLoaderFor } from "./RemoteImage.tsx";
import { useTheme } from "./theme.ts";

const SIZE = 20;
const BOX = { width: 22, height: 22, alignItems: "center", justifyContent: "center" } as const;
const IMAGE_LAYOUT = { width: SIZE, height: SIZE, overflow: "hidden" } as const;
const IMAGE_STYLE = { cornerRadius: 4 } as const;

const loaderFor = (icon: string, size: number) =>
  isInlineSvgDataUrl(icon) || /\.svg(?:$|[?#])/i.test(icon)
    ? svgImageLoaderFor(icon, size * 3)
    : imageLoaderFor(icon, true);

/** The image of an icon URL once it has loaded: an Image never reports a load that failed. */
export function useIconImage(icon: string | undefined, size: number): ImageLoader | null {
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    if (icon === undefined) return;
    let current = true;
    loaderFor(icon, size)
      .loadImage()
      .then(
        () => {
          if (current) setLoaded(icon);
        },
        () => undefined,
      );
    return () => {
      current = false;
    };
  }, [icon, size]);
  return icon !== undefined && icon === loaded ? loaderFor(icon, size) : null;
}

/** As on web: the MCP server's own icon, else a globe for an address or a terminal for a command. */
export function McpServerIcon(props: {
  readonly icon: string | undefined;
  readonly command: boolean;
}) {
  const theme = useTheme();
  const image = useIconImage(props.icon, SIZE);
  return (
    <View layout={BOX}>
      {image !== null ? (
        <Image image={image} resizeMode="contain" layout={IMAGE_LAYOUT} style={IMAGE_STYLE} />
      ) : (
        <Icon name={props.command ? "terminal" : "globe"} size={SIZE} color={theme.iconMuted} />
      )}
    </View>
  );
}
