import { useGT } from "gt-react-native";
import { Platform } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppActivityIndicator } from "./AppActivityIndicator";
import { ListRowLayout, type ListRowContentProps } from "./ListRowLayout";
import { RowPressable } from "./RowPressable";

export function ListActionRow(
  props: ListRowContentProps & {
    readonly tone?: "default" | "danger";
    readonly loading?: boolean;
    readonly expanded?: boolean;
    readonly onPress: () => void;
  },
) {
  const gt = useGT();
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const disabled = Boolean(props.disabled || props.loading);
  const disclosure = props.expanded !== undefined && !disabled;
  const action =
    Platform.OS === "android" && disclosure ? (props.expanded ? "collapse" : "expand") : undefined;
  const hint =
    Platform.OS === "ios" && disclosure
      ? props.expanded
        ? gt`Show less`
        : gt`Show more`
      : undefined;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityHint={props.problem ?? props.description ?? hint}
      accessibilityActions={action ? [{ name: action }] : undefined}
      onAccessibilityAction={
        action
          ? (event) => {
              if (event.nativeEvent.actionName === action) props.onPress();
            }
          : undefined
      }
      accessibilityState={{
        disabled,
        busy: Boolean(props.loading),
        ...(props.expanded === undefined ? {} : { expanded: props.expanded }),
      }}
      accessibilityValue={
        props.expanded !== undefined && props.detail ? { text: props.detail } : undefined
      }
      disabled={disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className="bg-grouped-card"
    >
      <ListRowLayout
        {...props}
        disabled={disabled}
        accessory={
          props.loading ? (
            <AppActivityIndicator
              colorClassName={props.tone === "danger" ? "accent-danger-foreground" : "accent-icon"}
            />
          ) : undefined
        }
      />
    </RowPressable>
  );
}
