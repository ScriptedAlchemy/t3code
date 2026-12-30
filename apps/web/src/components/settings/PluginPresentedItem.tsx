import type {
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenPresentation,
} from "@t3tools/contracts/pluginScreens";
import {
  ActivityIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  ClockIcon,
  GitBranchIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react";
import { useId } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Badge } from "../ui/badge";

type PresentableItem = Extract<PluginScreenItem, { readonly kind: "text" | "link" }>;

const icons = {
  person: UserIcon,
  group: UsersIcon,
  activity: ActivityIcon,
  clock: ClockIcon,
  branch: GitBranchIcon,
  message: MessageSquareIcon,
  check: CheckIcon,
  warning: TriangleAlertIcon,
  refresh: RefreshCwIcon,
} satisfies Record<NonNullable<PluginScreenPresentation["icon"]>, unknown>;

/** `icon` stands in when the plugin names none, so a status never rests on color alone. */
const statuses = {
  neutral: { badge: "secondary", tile: "bg-muted text-muted-foreground", icon: undefined },
  positive: {
    badge: "success",
    tile: "bg-success/8 text-success-foreground dark:bg-success/16",
    icon: CheckIcon,
  },
  warning: {
    badge: "warning",
    tile: "bg-warning/8 text-warning-foreground dark:bg-warning/16",
    icon: TriangleAlertIcon,
  },
  negative: {
    badge: "error",
    tile: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
    icon: CircleAlertIcon,
  },
  active: {
    badge: "info",
    tile: "bg-info/8 text-info-foreground dark:bg-info/16",
    icon: ActivityIcon,
  },
} as const satisfies Record<NonNullable<PluginScreenPresentation["status"]>, unknown>;

/** A text or link item that says how to present itself, drawn as a card. */
export function PluginPresentedItem({
  item,
  presentation,
  onLink,
}: {
  readonly item: PresentableItem;
  readonly presentation: PluginScreenPresentation;
  readonly onLink: (screen: {
    readonly screenId: string;
    readonly parameters: PluginScreenParameters;
  }) => void;
}) {
  const id = useId();
  const title = item.kind === "link" ? item.label : item.text;
  const detail = item.kind === "link" ? (item.detail ?? presentation.detail) : presentation.detail;
  const tone = item.kind === "text" ? item.tone : undefined;
  const status = statuses[presentation.status ?? (tone === "danger" ? "negative" : "neutral")];
  const Icon = presentation.icon ? icons[presentation.icon] : status.icon;
  // Only spans, since a link draws this inside its button.
  const content = (
    <>
      {Icon ? (
        <span
          className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", status.tile)}
        >
          <Icon aria-hidden className="size-4" />
        </span>
      ) : null}
      <span className="flex min-h-8 min-w-0 flex-1 flex-col justify-center gap-1">
        <span id={`${id}-title`} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            dir={textDirection(title)}
            className={cn(
              "min-w-0 grow basis-24 text-sm font-medium wrap-anywhere whitespace-pre-wrap",
              tone === "danger" && "text-destructive",
              tone === "muted" && "text-muted-foreground",
            )}
          >
            {title}
          </span>
          {presentation.badge ? (
            <Badge variant={status.badge} className="max-w-full">
              <span dir="auto" className="truncate">
                {presentation.badge}
              </span>
            </Badge>
          ) : null}
        </span>
        <span id={`${id}-more`} className="block space-y-2 empty:hidden">
          {detail ? (
            <span
              dir={textDirection(detail)}
              className="block text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground"
            >
              {detail}
            </span>
          ) : null}
          {presentation.metrics ? (
            <span className="grid grid-cols-[repeat(auto-fit,minmax(6rem,1fr))] gap-x-4 gap-y-2">
              {presentation.metrics.map((metric, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- A new answer replaces every metric; none moves.
                <span key={index} className="flex min-w-0 flex-col">
                  <span className="text-lg leading-tight font-semibold wrap-anywhere tabular-nums">
                    {metric.value}
                  </span>{" "}
                  <span className="text-xs wrap-anywhere text-muted-foreground">
                    {metric.label}
                  </span>
                </span>
              ))}
            </span>
          ) : null}
        </span>
      </span>
    </>
  );
  if (item.kind === "text") {
    return <div className="flex items-start gap-3 rounded-md border px-3 py-2">{content}</div>;
  }
  return (
    <button
      type="button"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-more`}
      className="flex w-full items-start gap-3 rounded-md border px-3 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={() => onLink({ screenId: item.screenId, parameters: item.parameters ?? {} })}
    >
      {content}
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 self-center text-muted-foreground" />
    </button>
  );
}
