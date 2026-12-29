import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { Image, View } from "nitro-ui-renderer";
import { Platform } from "nitro-ui-core";

import { Icon } from "../../ui/Icon.tsx";
import { useIconImage } from "../../ui/McpServerIcon.tsx";
import { useTheme } from "../../ui/theme.ts";

/** The Android icon set has no puzzle piece. */
export const PLUGIN_ICON = Platform.OS === "ios" ? "puzzlepiece.extension" : "cable.connector";

/** The plugin's own icon as a rounded tile, else a glyph for its kind on a plain one. */
export function PluginIcon(props: {
  readonly plugin: Pick<PluginCatalogEntry, "icon" | "kind">;
  readonly size: number;
}) {
  const { plugin, size } = props;
  const theme = useTheme();
  const image = useIconImage(plugin.icon, size);
  const layout = { width: size, height: size, overflow: "hidden" } as const;
  const cornerRadius = size * 0.23;
  if (image !== null) {
    return <Image image={image} resizeMode="cover" layout={layout} style={{ cornerRadius }} />;
  }
  return (
    <View
      layout={{ ...layout, alignItems: "center", justifyContent: "center" }}
      style={{ background: theme.subtleStrong, cornerRadius }}
    >
      <Icon
        name={plugin.kind === "provider" ? "person.crop.circle" : PLUGIN_ICON}
        size={size * 0.55}
        color={theme.icon}
      />
    </View>
  );
}
