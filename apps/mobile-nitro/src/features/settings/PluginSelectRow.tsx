import { View } from "nitro-ui-renderer";

import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ValueRow } from "./controls.tsx";

/** apps/mobile's SettingsSelectRow: a label and its value, opening a menu to pick another. */
export function SelectRow(props: {
  readonly label: string;
  readonly selected: string;
  readonly placeholder?: string | undefined;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly disabled?: boolean;
  readonly onSelect: (value: string) => void;
}) {
  const { label, selected, options } = props;
  const value =
    options.find((option) => option.value === selected)?.label ?? props.placeholder ?? "";
  return (
    <View>
      <ValueRow
        label={label}
        value={value}
        wrap
        chevron="down"
        disabled={props.disabled === true}
        menu={
          <MenuOverlay
            accessibilityTitle={`${label}, ${value}`}
            items={options.map((option) => ({
              id: option.value,
              title: option.label,
              group: "",
              on: option.value === selected,
            }))}
            onSelect={props.onSelect}
          />
        }
      />
    </View>
  );
}
