import { useRouter } from "@tanstack/react-router";
import type { ViewPlace } from "@t3tools/client-runtime/pluginRuntime/screenViewRules";
import { useLayoutEffect } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { useProject } from "~/state/entities";
import type { validatePluginPageSearch } from "./pluginPageNavigation";
import { PageUnavailable } from "./PluginPageSurface";
import { ScreenViewSlot } from "./ScreenViewSlot";
import { arriveAtPage, leavePage } from "./screenViewNavigation";

/** A screen's live view as a full page for a project, with no chat beside it. */
export function ScreenViewPage(props: {
  readonly viewId: string;
  readonly scope: ReturnType<typeof validatePluginPageSearch>;
}) {
  const { viewId } = props;
  const { environmentId, projectId } = props.scope;
  const project = useProject(environmentId && projectId ? { environmentId, projectId } : null);
  if (!environmentId || !projectId || !project || project.archivedAt != null || project.isScratch)
    return <PageUnavailable />;
  return <ListedPage key={viewId} viewId={viewId} place={{ environmentId, projectId }} />;
}

function ListedPage({ viewId, place }: { readonly viewId: string; readonly place: ViewPlace }) {
  const view = useOwnerWindow();
  const router = useRouter();
  const { environmentId, projectId } = place;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a link, Back or a trip reached this address, so the view's store moves there before it paints
  useLayoutEffect(
    () => arriveAtPage(view, viewId, { environmentId, projectId }),
    [view, viewId, environmentId, projectId],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the page closes the view in its store
  useLayoutEffect(() => () => leavePage(view, viewId, router), [view, viewId, router]);
  return <ScreenViewSlot viewId={viewId} />;
}
