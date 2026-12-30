import type { PluginScreenPresentation } from "@t3tools/contracts/pluginScreens";
import { Text, View } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { useButtonLabel } from "../../ui/uikit.ts";

type Metric = NonNullable<PluginScreenPresentation["metrics"]>[number];

const ICONS: Record<NonNullable<PluginScreenPresentation["icon"]>, string> = {
  person: "person",
  group: "person.2",
  activity: "waveform",
  clock: "clock",
  branch: "arrow.triangle.branch",
  message: "bubble.left",
  check: "checkmark",
  warning: "exclamationmark.triangle",
  refresh: "arrow.clockwise",
};

const ROW_LAYOUT = {
  gap: rem(0.75),
  minHeight: rem(3.5),
  justifyContent: "center",
  paddingLeft: rem(1),
  paddingRight: rem(1),
  paddingTop: rem(0.75),
  paddingBottom: rem(0.75),
} as const;

/** A plugin screen's text or link with presentation: an icon, a badge, details and metrics. */
export function PluginPresentedRow(props: {
  readonly title: string;
  readonly tone?: "muted" | "danger" | undefined;
  readonly detail?: string | undefined;
  readonly presentation: PluginScreenPresentation;
  /** Shown when the plugin names no icon. */
  readonly fallbackIcon?: string;
  readonly onPress?: () => void;
}) {
  const { title, tone, detail, presentation, onPress } = props;
  const { badge, status, metrics = [] } = presentation;
  const theme = useTheme();
  const size = useTextRoles();
  const button = useButtonLabel(
    [title, badge, detail, ...metrics.map(({ label, value }) => `${label}: ${value}`)]
      .filter(Boolean)
      .join(", "),
    false,
  );
  const colors = {
    neutral: { text: theme.secondary, surface: colorWithAlpha(theme.foreground, 0.08) },
    positive: { text: theme.done, surface: colorWithAlpha(theme.done, 0.1) },
    warning: { text: theme.warningForeground, surface: theme.warningBackground },
    negative: { text: theme.danger, surface: theme.dangerBackground },
    active: { text: theme.primaryText, surface: colorWithAlpha(theme.primary, 0.12) },
  }[status ?? "neutral"];
  const icon = presentation.icon === undefined ? props.fallbackIcon : ICONS[presentation.icon];
  const content = (
    <>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: rem(0.75) }}>
        {icon !== undefined ? (
          <View
            layout={{
              width: 36,
              height: 36,
              flexShrink: 0,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{ background: colors.surface, cornerRadius: 10 }}
          >
            <Icon
              name={icon}
              size={18}
              color={status === undefined || status === "neutral" ? theme.icon : colors.text}
            />
          </View>
        ) : status !== undefined && badge === undefined ? (
          <View
            layout={{ width: 8, height: 8, flexShrink: 0 }}
            style={{ background: colors.text, cornerRadius: 4 }}
          />
        ) : null}
        <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
          {/* A badge that does not fit beside the title wraps below it. */}
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              columnGap: 8,
              rowGap: 4,
            }}
          >
            <Text
              fontSize={size("body")}
              fontWeight={tone === "muted" ? "regular" : "medium"}
              color={
                tone === "danger"
                  ? theme.danger
                  : tone === "muted"
                    ? theme.secondary
                    : theme.foreground
              }
              numberOfLines={0}
              layout={{ flexShrink: 1, maxWidth: "100%" }}
            >
              {title}
            </Text>
            {badge === undefined ? null : (
              <View
                layout={{
                  flexShrink: 1,
                  maxWidth: "100%",
                  paddingLeft: 8,
                  paddingRight: 8,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
                style={{ background: colors.surface, cornerRadius: 8 }}
              >
                <Text
                  fontSize={size("caption")}
                  fontWeight="medium"
                  color={colors.text}
                  numberOfLines={0}
                >
                  {badge}
                </Text>
              </View>
            )}
          </View>
          {detail === undefined ? null : (
            <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={0}>
              {detail}
            </Text>
          )}
        </View>
        {onPress === undefined ? null : (
          <Icon name="chevron.right" size={16} color={theme.chevron} />
        )}
      </View>
      {metrics.length === 0 ? null : <Metrics metrics={metrics} />}
    </>
  );
  return onPress === undefined ? (
    <View layout={ROW_LAYOUT}>{content}</View>
  ) : (
    <Pressable ref={button} onPress={onPress} layout={ROW_LAYOUT}>
      {content}
    </Pressable>
  );
}

function Metrics(props: { readonly metrics: ReadonlyArray<Metric> }) {
  const theme = useTheme();
  const size = useTextRoles();
  const { metrics } = props;
  // Four side by side leave no room for a label on a phone.
  const rows = metrics.length > 3 ? [metrics.slice(0, 2), metrics.slice(2)] : [metrics];
  return (
    <View layout={{ gap: 8 }}>
      {rows.map((row, rowIndex) => (
        // oxlint-disable-next-line react/no-array-index-key -- Labels can repeat, and a new answer replaces every row.
        <View key={rowIndex} layout={{ flexDirection: "row", gap: 8 }}>
          {row.map((metric, index) => (
            <View
              // oxlint-disable-next-line react/no-array-index-key -- As above.
              key={index}
              layout={{
                flex: 1,
                minWidth: 0,
                gap: 2,
                paddingLeft: 10,
                paddingRight: 10,
                paddingTop: 8,
                paddingBottom: 8,
              }}
              style={{ background: colorWithAlpha(theme.foreground, 0.05), cornerRadius: 12 }}
            >
              <Text fontSize={size("caption")} color={theme.muted} numberOfLines={0}>
                {metric.label}
              </Text>
              <Text
                fontSize={size("headline")}
                fontWeight="semibold"
                color={theme.foreground}
                numberOfLines={0}
              >
                {metric.value}
              </Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}
