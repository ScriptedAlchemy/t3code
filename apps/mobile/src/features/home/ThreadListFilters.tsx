import { useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import { Menu } from "../../components/ui/Menu";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomeListFilterMenuEnvironment } from "./home-list-filter-menu";

export function ThreadListFilters(props: {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projectMenu: ReadonlyArray<AppBarMenuItem>;
  /** What the chosen project offers, such as its plugins' screens. */
  readonly projectActions: ReadonlyArray<AppBarMenuItem>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedProjectTitle: string | null;
  readonly hideOfflineEnvironments: boolean;
  readonly onEnvironmentChange: (environmentId: EnvironmentId | null) => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly selectionActive?: boolean;
  readonly onToggleSelectionMode?: () => void;
  /** List padding the scroller bleeds through so pills start where row content does. */
  readonly gutter: number;
}) {
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const selectedEnvironment = props.environments.find(
    (environment) => environment.environmentId === props.selectedEnvironmentId,
  );
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -props.gutter, overflow: "visible" }}
      contentContainerStyle={{ paddingHorizontal: 20, alignItems: "center", minHeight: 44, gap: 8 }}
    >
      <ListFilterMenu
        label={
          selectedEnvironment?.label ??
          (props.hideOfflineEnvironments ? gt`Online environments` : gt`All environments`)
        }
        selectionIcon={selectedEnvironment?.icon}
        accessibilityLabel={gt`Filter threads by environment`}
        active={selectedEnvironment !== undefined || props.hideOfflineEnvironments}
        actions={[
          {
            id: "all",
            title: gt`All environments`,
            state: props.selectedEnvironmentId === null ? "on" : "off",
          },
          ...props.environments.map((environment) => ({
            id: JSON.stringify(environment.environmentId),
            title: environment.label,
            image: environment.icon,
            state:
              environment.environmentId === props.selectedEnvironmentId
                ? ("on" as const)
                : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onEnvironmentChange(null);
          else {
            const environment = props.environments.find(
              (candidate) => JSON.stringify(candidate.environmentId) === id,
            );
            if (environment) props.onEnvironmentChange(environment.environmentId);
          }
        }}
      />
      <ListFilterMenu
        label={props.selectedProjectTitle ?? gt`All projects`}
        accessibilityLabel={gt`Filter threads by project`}
        active={props.selectedProjectTitle !== null}
        actions={menuActionsFromAppBarItems(props.projectMenu)}
        onSelect={(id) => findAppBarMenuItem(props.projectMenu, id)?.onPress()}
      />
      {props.projectActions.length > 0 ? (
        <Menu
          accessible
          accessibilityLabel={
            props.selectedProjectTitle === null
              ? gt`More actions`
              : gt`Group actions for ${{ name: props.selectedProjectTitle }}`
          }
          accessibilityRole="button"
          actions={menuActionsFromAppBarItems(props.projectActions)}
          onPressAction={({ nativeEvent }) =>
            findAppBarMenuItem(props.projectActions, nativeEvent.event)?.onPress()
          }
        >
          <View
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            className="size-[44px] items-center justify-center"
          >
            <SymbolView
              name="ellipsis"
              size={14}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
          </View>
        </Menu>
      ) : null}
      {props.selectedEnvironmentId !== null || props.selectedProjectTitle !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Reset thread filters`}
          className="h-[44px] w-[44px] items-center justify-center"
          onPress={() => {
            props.onEnvironmentChange(null);
            props.onProjectChange(null);
          }}
        >
          <SymbolView name="xmark.circle.fill" size={18} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
      {props.onToggleSelectionMode ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.selectionActive ? gt`Cancel selection` : gt`Select threads`}
          accessibilityState={{ selected: props.selectionActive }}
          className="min-h-[44px] justify-center active:opacity-70"
          onPress={props.onToggleSelectionMode}
        >
          <Chip
            label={gt({ context: "verb, enters multi-select mode for threads" })`Select`}
            icon="checkmark.circle"
            selected={props.selectionActive}
            glass
            colorScheme={themeAppearance}
          />
        </Pressable>
      ) : null}
    </ScrollView>
  );
}
