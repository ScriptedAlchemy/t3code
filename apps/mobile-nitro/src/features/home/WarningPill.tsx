import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect } from "react";

import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";

// Android's new chat button sits 16dp above the tabs and is 56dp tall.
const BOTTOM_OFFSET = Platform.OS === "android" ? 16 + 56 + 12 : 12;
/** The offset, the collapsed pill's height (42pt minHeight + 2pt border) and 8pt breathing room. */
const COLLAPSED_CLEARANCE = BOTTOM_OFFSET + 42 + 2 + 8;

/** Reports how much room a list must leave at its end while a pill shows. */
export function useWarningPillClearance(
  visible: boolean,
  onClearanceChange: ((clearance: number) => void) | undefined,
) {
  const insets = useSafeArea("bottom");
  const clearance = visible
    ? COLLAPSED_CLEARANCE + (Platform.OS === "android" ? insets.bottom : 0)
    : 0;
  useEffect(() => {
    onClearanceChange?.(clearance);
  }, [clearance, onClearanceChange]);
}

/** The home screen's warning: one line that expands in place to explain itself. */
export function WarningPill(props: {
  readonly title: string;
  readonly expanded: boolean;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right", "bottom");
  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 16,
        right: insets.right + 16,
        bottom: insets.bottom + BOTTOM_OFFSET,
      }}
    >
      <View
        layout={{ borderWidth: 1, overflow: "hidden" }}
        style={{
          background: theme.warningBackground,
          borderColor: theme.warningBorder,
          cornerRadius: props.expanded ? 18 : 22,
        }}
      >
        <Pressable
          onPress={() => props.onExpandedChange(!props.expanded)}
          layout={{
            minHeight: 42,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 14,
            paddingRight: 12,
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Icon name="exclamationmark.triangle" size={14} color={theme.warningForeground} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.warningForeground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1, minWidth: 0 }}
          >
            {props.title}
          </Text>
          <Icon
            name={props.expanded ? "chevron.up" : "chevron.down"}
            size={11}
            color={theme.warningForeground}
          />
        </Pressable>
        {props.expanded ? (
          <View style={{ background: theme.cardAlt }}>
            <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
            <View
              layout={{
                gap: 12,
                paddingLeft: 14,
                paddingRight: 14,
                paddingBottom: 14,
                paddingTop: 4,
              }}
            >
              {props.children}
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function HideOption(props: { readonly label: string; readonly onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable onPress={props.onPress} layout={{ paddingTop: 4, paddingBottom: 4 }}>
      <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
        {props.label}
      </Text>
    </Pressable>
  );
}
