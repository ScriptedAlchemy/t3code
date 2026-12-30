import type { PluginScreenItem, PluginScreenPresentation } from "@t3tools/contracts/pluginScreens";
import { Platform, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { StatusPill } from "../../../components/StatusPill";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { RowPressable } from "../../../components/ui/RowPressable";
import { cn } from "../../../lib/cn";

type TextItem = Extract<PluginScreenItem, { readonly kind: "text" }>;
type LinkItem = Extract<PluginScreenItem, { readonly kind: "link" }>;

const ICONS = {
  person: "person.crop.circle",
  group: "person.2",
  activity: "waveform",
  clock: "clock",
  branch: "arrow.triangle.branch",
  message: "text.bubble",
  check: "checkmark",
  warning: "exclamationmark.triangle",
  refresh: "arrow.clockwise",
} as const satisfies Record<NonNullable<PluginScreenPresentation["icon"]>, AppSymbolName>;

/** `icon` stands in when the plugin names none, so a status never rests on color alone. */
const STATUSES = {
  neutral: {
    surface: "bg-subtle",
    text: "text-foreground-secondary",
    tint: "accent-icon-muted",
    icon: undefined,
  },
  positive: {
    surface: "bg-adaptive-emerald-500-a12-a16",
    text: "text-adaptive-emerald-700-300",
    tint: "accent-adaptive-emerald-700-300",
    icon: ICONS.check,
  },
  warning: {
    surface: "bg-warning",
    text: "text-warning-foreground",
    tint: "accent-warning-foreground",
    icon: ICONS.warning,
  },
  negative: {
    surface: "bg-danger",
    text: "text-danger-foreground",
    tint: "accent-danger-foreground",
    icon: "exclamationmark.circle",
  },
  active: {
    surface: "bg-update",
    text: "text-update-foreground",
    tint: "accent-update-foreground",
    icon: ICONS.activity,
  },
} as const satisfies Record<
  NonNullable<PluginScreenPresentation["status"]>,
  {
    readonly surface: string;
    readonly text: string;
    readonly tint: string;
    readonly icon: AppSymbolName | undefined;
  }
>;

type Metric = NonNullable<PluginScreenPresentation["metrics"]>[number];
const metricLabel = ({ label, value }: Metric) => `${label}: ${value}`;

function PresentedContent(props: {
  readonly presentation: PluginScreenPresentation;
  readonly title: string;
  readonly detail: string | undefined;
  readonly tone?: TextItem["tone"];
  readonly fallbackIcon?: AppSymbolName;
  readonly selectable?: boolean;
}) {
  const { badge, icon: iconName, metrics, status } = props.presentation;
  const colors = STATUSES[status ?? (props.tone === "danger" ? "negative" : "neutral")];
  const icon = iconName ? ICONS[iconName] : (colors.icon ?? props.fallbackIcon);
  return (
    <View className="flex-row items-start gap-3">
      {icon ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className={cn("size-9 items-center justify-center rounded-full", colors.surface)}
        >
          <SymbolView name={icon} size={18} tintColorClassName={colors.tint} type="monochrome" />
        </View>
      ) : null}
      <View className="min-h-9 min-w-0 flex-1 justify-center gap-1">
        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
          <Text
            selectable={props.selectable}
            textRole="body"
            className={cn(
              "shrink",
              (props.detail || metrics) && "font-t3-medium",
              props.tone === "muted" && "text-foreground-muted",
              props.tone === "danger" && "text-danger-foreground",
            )}
          >
            {props.title}
          </Text>
          {badge ? (
            <View className="max-w-full">
              <StatusPill
                size="compact"
                label={badge}
                pillClassName={colors.surface}
                textClassName={colors.text}
              />
            </View>
          ) : null}
        </View>
        {props.detail ? (
          <Text selectable={props.selectable} textRole="footnote" className="text-foreground-muted">
            {props.detail}
          </Text>
        ) : null}
        {metrics ? (
          <View className="flex-row flex-wrap gap-x-5 gap-y-2 pt-1">
            {metrics.map((metric, index) => (
              <View
                // oxlint-disable-next-line react/no-array-index-key -- A new answer replaces every metric, and labels can repeat.
                key={index}
                accessible
                accessibilityLabel={metricLabel(metric)}
                className="max-w-full"
              >
                <Text textRole="footnote" className="font-t3-semibold tabular-nums">
                  {metric.value}
                </Text>
                <Text textRole="caption" className="text-foreground-muted">
                  {metric.label}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function PluginScreenPresentedText(props: {
  readonly item: TextItem;
  readonly presentation: PluginScreenPresentation;
}) {
  return (
    <View className="px-4 py-3">
      <PresentedContent
        selectable
        presentation={props.presentation}
        title={props.item.text}
        detail={props.presentation.detail}
        tone={props.item.tone}
      />
    </View>
  );
}

export function PluginScreenPresentedLink(props: {
  readonly item: LinkItem;
  readonly presentation: PluginScreenPresentation;
  readonly onPress: () => void;
}) {
  const { item, presentation } = props;
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const detail = item.detail ?? presentation.detail;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={[
        item.label,
        presentation.badge,
        detail,
        ...(presentation.metrics ?? []).map(metricLabel),
      ]
        .filter(Boolean)
        .join(", ")}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className="bg-grouped-card"
    >
      <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
        <View className="min-w-0 flex-1">
          <PresentedContent
            presentation={presentation}
            title={item.label}
            detail={detail}
            fallbackIcon="doc.text"
          />
        </View>
        <SymbolView
          name="chevron.right"
          size={16}
          tintColorClassName="accent-chevron"
          type="monochrome"
          weight="semibold"
        />
      </View>
    </RowPressable>
  );
}
