import { View } from "nitro-ui-renderer";

import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ValueRow } from "./controls.tsx";

/** apps/mobile's SettingsSelectRow: a label and its value, opening a menu to pick another. */
export function SelectRow(props: {
  readonly label: string;
  readonly selected: string;
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly disabled?: boolean;
  readonly onSelect: (value: string) => void;
}) {
  const { label, selected, options } = props;
  return (
    <View>
      <ValueRow
        label={label}
        value={options.find(({ value }) => value === selected)?.label ?? ""}
        chevron="down"
        disabled={props.disabled === true}
        menu={
          <MenuOverlay
            accessibilityTitle={label}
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
