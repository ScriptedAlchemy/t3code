import type { PluginCatalogEntry } from "@t3tools/contracts/pluginCatalog";
import { Image } from "expo-image";
import { useState } from "react";
import { View } from "react-native";

import { SymbolView } from "../../../components/ui/AppSymbol";

/** The plugin's own icon as a rounded tile, else a glyph for its kind on a plain one. */
export function PluginIcon(props: {
  readonly plugin: Pick<PluginCatalogEntry, "icon" | "kind">;
  readonly size: number;
}) {
  const { plugin, size } = props;
  const [failed, setFailed] = useState<string | null>(null);
  const box = { width: size, height: size, borderRadius: size * 0.23 };
  if (plugin.icon !== undefined && plugin.icon !== failed) {
    return (
      <Image
        source={{ uri: plugin.icon }}
        contentFit="cover"
        style={box}
        onError={() => setFailed(plugin.icon ?? null)}
      />
    );
  }
  return (
    <View className="items-center justify-center bg-subtle-strong" style={box}>
      <SymbolView
        name={plugin.kind === "provider" ? "person.crop.circle" : "puzzlepiece.extension"}
        size={size * 0.55}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </View>
  );
}
