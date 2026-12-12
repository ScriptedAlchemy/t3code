import {
  UiViewSurface,
  type UiViewData,
  type UiViewName,
  type UiViewScope,
} from "@t3tools/plugin-api/ui";
import type { ReactNode } from "react";

import { getUiComposition } from "../../federation/uiComposition";
import { HostPluginScope } from "./HostPluginScope";

export function HostViewSurface<K extends UiViewName>(props: {
  readonly surface: K;
  readonly scope: UiViewScope;
  readonly data: UiViewData[K];
  readonly children?: ReactNode;
  readonly enabled?: boolean;
}) {
  if (props.enabled === false) return props.children;
  return <UiViewSurface registry={getUiComposition()} Provider={HostPluginScope} {...props} />;
}
