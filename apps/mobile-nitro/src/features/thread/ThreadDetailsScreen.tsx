import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { NO_ENVIRONMENT_ID } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import { isPluginRuntimeKind } from "@t3tools/client-runtime/pluginRuntime/contributions";
import type { ThreadDetailsViewData } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  THREAD_DETAILS_KINDS,
  threadDetailsMount,
  threadDetailsOwner,
  threadDetailsViewData,
  type ThreadDetailsOwner,
} from "@t3tools/client-runtime/pluginRuntime/threadDetails";
import {
  applyOriginalReport,
  builtInDetailsLayout,
  forgetOriginalReport,
  type OriginalReport,
} from "@t3tools/client-runtime/pluginRuntime/threadDetailsRules";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useLayoutEffect, useRef, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View, type ViewRef } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { measureOnNextFrame } from "./measureOnNextFrame.ts";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";
import { useViewPreferences } from "../plugins/viewPreferences.ts";

/** Whether this environment serves a plugin view for a thread's details. */
export function useHasThreadDetailsPlugins(environmentId: EnvironmentId | null): boolean {
  return usePluginRuntimeContributions(environmentId ?? NO_ENVIRONMENT_ID, "view").some((view) =>
    isPluginRuntimeKind(view, ...THREAD_DETAILS_KINDS),
  );
}

/** apps/mobile's ThreadDetailsSheet: a server thread's details, owned by the readable thread. */
export function ThreadDetailsScreen() {
  const params = useRoute().params as DetailRoutes["ThreadDetails"];
  const [threadRef] = useState<ScopedThreadRef>(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const { environmentId, threadId } = threadRef;
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  return (
    <ThreadDetailsContent
      environmentId={environmentId}
      owner={threadDetailsOwner({ kind: "thread", environmentId, threadId, thread, canRead })}
      data={threadDetailsViewData({ project, worktreePath: thread?.worktreePath ?? null })}
      missing={thread === null}
    />
  );
}

/**
 * apps/mobile's DraftThreadDetailsSheet: a draft has no server thread yet, so its project owns the
 * views, as on web, and its working directory is the project's checkout a new chat starts in.
 */
export function DraftThreadDetailsScreen() {
  const params = useRoute().params as DetailRoutes["DraftThreadDetails"];
  const project = useAtomValue(projectAtomOrNone(params.environmentId, params.projectId));
  return (
    <ThreadDetailsContent
      environmentId={params.environmentId}
      owner={threadDetailsOwner({
        kind: "draft",
        environmentId: params.environmentId,
        projectId: params.projectId,
      })}
      data={threadDetailsViewData({ project, worktreePath: null })}
      missing={project === null}
    />
  );
}

/**
 * Details as web's thread details card shows them, with the plugin views placed on them. The page
 * composes the views as web does and keeps a placeholder where the built-in view sits; this screen
 * draws its rows over that placeholder, so decorators wrap them and contributions follow them.
 */
function ThreadDetailsContent(props: {
  readonly environmentId: EnvironmentId;
  readonly owner: ThreadDetailsOwner | null;
  readonly data: ThreadDetailsViewData;
  readonly missing: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, owner, data } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const views = usePluginRuntimeContributions(environmentId, "view").filter((view) =>
    isPluginRuntimeKind(view, ...THREAD_DETAILS_KINDS),
  );
  const admitted = admittedRuntimeReleases(config, environmentId).filter(({ pluginId }) =>
    views.some((view) => view.pluginId === pluginId),
  );
  const bridge = useFeatureBridge(owner, admitted);
  const preferences = useViewPreferences(owner === null ? null : environmentId, admitted);
  const page =
    owner !== null && admitted.length > 0
      ? JSON.stringify([owner, admitted, bridge.context])
      : null;
  const mount =
    owner === null
      ? null
      : threadDetailsMount({
          owner,
          data,
          admitted,
          feature: bridge.context,
          preferences: preferences.snapshot,
        });
  // A report applies only to the page shown when it lands, not the one it was sent for.
  const currentPage = useRef(page);
  // Reports land after renders, so they read the page shown then.
  useLayoutEffect(() => {
    currentPage.current = page;
  });
  const [kept, setKept] = useState<OriginalReport | null>(null);
  const drawn = builtInDetailsLayout(page, kept);
  const rows = [
    { key: "project", label: m(msg("Project")), value: data.projectName },
    { key: "cwd", label: m(msg("Working directory")), value: data.workingDirectory },
  ].filter((row): row is typeof row & { value: string } => row.value !== null);
  // Nitro views report no layout events, so the rows are measured on the frame after each render;
  // an unchanged height renders nothing. The page's placeholder takes that height.
  const rowsView = useRef<ViewRef | null>(null);
  const [rowsHeight, setRowsHeight] = useState<number>();
  useLayoutEffect(() =>
    measureOnNextFrame(() => rowsView.current?.getFrame().height, setRowsHeight),
  );
  const builtIn =
    rows.length > 0 ? (
      <View
        key="built-in"
        ref={(view) => {
          rowsView.current = view;
        }}
      >
        <GroupedSection separated>
          {rows.map((row) => (
            <GroupedRow key={row.key} title={row.label} subtitle={row.value} subtitleLines={3} />
          ))}
        </GroupedSection>
      </View>
    ) : null;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Thread details")) }} />
      <ScrollPage paddingHorizontal={16} paddingBottom={24}>
        {drawn.mode === "inline" ? builtIn : null}
        {mount !== null && page !== null ? (
          <View key="plugins">
            <PluginRuntimeView
              // A new owner, admitted release or grant is a new page.
              key={page}
              environmentId={environmentId}
              mount={mount}
              handlers={{ ...bridge.handlers, ...capabilityHandlers(mount, preferences.services) }}
              viewPreferences={preferences.snapshot}
              label={m(msg("Thread details"))}
              fitContent
              viewData={data}
              {...(rowsHeight === undefined ? {} : { originalHeight: rowsHeight })}
              onOriginal={(placement) =>
                setKept((last) => applyOriginalReport(last, currentPage.current, page, placement))
              }
              onFailed={() => setKept((last) => forgetOriginalReport(last, page))}
            />
            {drawn.mode === "over" ? (
              <View layout={{ position: "absolute", top: drawn.top, left: 0, right: 0 }}>
                {builtIn}
              </View>
            ) : null}
          </View>
        ) : null}
        {props.missing ? (
          <Text
            key="missing"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            layout={{ paddingTop: 24 }}
          >
            {m(msg("This thread isn't available."))}
          </Text>
        ) : null}
      </ScrollPage>
    </View>
  );
}
