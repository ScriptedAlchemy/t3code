import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { useComposerCamera } from "./ComposerCamera";

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  readonly pluginActions?: ReadonlyArray<AppBarMenuItem>;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const gt = useGT();
  const { scale } = useAndroidControlSizing();
  const { camera, captureMedia } = useComposerCamera();
  const label = props.children ? gt`Add image` : gt`Add attachment`;
  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
    >
      <SymbolView
        name="plus"
        size={Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  const actions: AppBarMenuItem[] = [
    {
      id: "camera",
      title: props.supportsFiles ? gt`Take Photo or Video` : gt`Take Photo`,
      icon: "camera",
      onPress: () => void props.onPickMedia({ captureMedia }),
    },
    {
      id: "photos",
      title: gt`Photo Library`,
      icon: "photo",
      onPress: () => void props.onPickMedia("library"),
    },
  ];
  if (props.supportsFiles && props.onPickFiles) {
    actions.push({
      id: "files",
      title: gt`Choose Files`,
      icon: "folder",
      onPress: props.onPickFiles,
    });
  }
  if (props.onAddSecret) {
    actions.push({ id: "secret", title: gt`Add Secret`, icon: "lock", onPress: props.onAddSecret });
  }
  if (props.pluginActions) actions.push(...props.pluginActions);

  return (
    <>
      {camera}
      {props.disabled ? (
        button
      ) : (
        <Menu
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          actions={menuActionsFromAppBarItems(actions)}
          onPressAction={({ nativeEvent }) =>
            findAppBarMenuItem(actions, nativeEvent.event)?.onPress()
          }
        >
          {button}
        </Menu>
      )}
    </>
  );
}
