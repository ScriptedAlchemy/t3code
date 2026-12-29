import { Platform, View } from "react-native";

import { useResolveClassNames } from "uniwind";
import { SymbolView } from "./AppSymbol";
import { Button } from "./Button";
import { ListRowLayout, type ListRowContentProps } from "./ListRowLayout";
import { RadioIndicator } from "./RadioIndicator";
import { RowPressable } from "./RowPressable";

export function ListRow(
  props: ListRowContentProps & {
    readonly onPress: () => void;
    readonly tone?: "default" | "danger";
    /** Marks the row as the chosen option while it still navigates. */
    readonly selected?: boolean;
    /** A button in the chevron's place. Screen readers offer it as an action of the row. */
    readonly action?:
      | {
          readonly label: string;
          readonly tone: "primary" | "secondary";
          readonly loading: boolean;
          readonly disabled: boolean;
          readonly onPress: () => void;
        }
      | undefined;
  },
) {
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const { action } = props;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[props.label, props.problem, props.description, props.detail]
        .filter(Boolean)
        .join(", ")}
      accessibilityState={{
        disabled: Boolean(props.disabled),
        ...(props.selected === undefined ? {} : { checked: props.selected }),
      }}
      {...(action === undefined || action.disabled
        ? {}
        : {
            accessibilityActions: [{ name: "button", label: action.label }],
            onAccessibilityAction: action.onPress,
          })}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className="bg-grouped-card"
    >
      <ListRowLayout
        {...props}
        accessory={
          <View className="flex-row items-center gap-3">
            {props.selected === undefined ? null : (
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                className="size-6 items-center justify-center"
              >
                {Platform.OS === "android" ? (
                  <RadioIndicator selected={props.selected} />
                ) : props.selected ? (
                  <SymbolView
                    name="checkmark"
                    size={18}
                    tintColorClassName="accent-primary-text"
                    type="monochrome"
                    weight="semibold"
                  />
                ) : null}
              </View>
            )}
            {action === undefined ? (
              <SymbolView
                name="chevron.right"
                size={16}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            ) : (
              <Button size="compact" {...action} />
            )}
          </View>
        }
      />
    </RowPressable>
  );
}
