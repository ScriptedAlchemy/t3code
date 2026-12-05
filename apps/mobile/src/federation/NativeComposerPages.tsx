import type { NativePluginScope } from "@t3tools/plugin-api/native-release";
import { useGT } from "gt-react-native";
import { Keyboard } from "react-native";

import { ComposerInlineControl } from "../components/ComposerToolbar";
import { Menu } from "../components/ui/Menu";
import { useNativePluginPages } from "./nativePlugins";
import { openNativePage } from "./navigation";

export function NativeComposerPages(props: {
  readonly scope: NativePluginScope;
  readonly size: "regular" | "large";
  readonly compact: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const pages = useNativePluginPages().filter((entry) =>
    entry.declaration.locations.includes("composer"),
  );
  if (pages.length === 0) return null;
  const label = gt("Extensions");
  const button = (
    <ComposerInlineControl
      size={props.size}
      icon="square.grid.2x2"
      iconOnly={props.compact}
      label={label}
      accessibilityLabel={label}
      disabled={props.disabled}
      showChevron={false}
    />
  );
  if (props.disabled) return button;
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      actions={pages.map((entry) => ({
        id: `${entry.release.pluginId}/${entry.declaration.localId}`,
        title: entry.declaration.title,
        ...(entry.status === "available"
          ? {}
          : {
              subtitle: entry.status === "loading" ? gt("Loading…") : gt("Unavailable"),
              attributes: { disabled: true },
            }),
      }))}
      onPressAction={({ nativeEvent }) => {
        const entry = pages.find(
          (candidate) =>
            `${candidate.release.pluginId}/${candidate.declaration.localId}` === nativeEvent.event,
        );
        if (!entry) return;
        Keyboard.dismiss();
        openNativePage(entry, props.scope);
      }}
    >
      {button}
    </Menu>
  );
}
