import { capabilityHandlers } from "@t3tools/client-runtime/pluginRuntime/capabilities";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  scopeProjectRef,
  scopeThreadRef,
  NO_ENVIRONMENT_ID,
} from "@t3tools/client-runtime/environment";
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
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { ROW_MIN_HEIGHT } from "../../components/ui/listMetrics";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useProject, useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions";
import { useViewPreferences } from "../plugins/viewPreferences";
import { useFeatureBridge } from "../plugins/useFeatureBridge";

/** Whether this environment serves a plugin view for a thread's details. */
export function useHasThreadDetailsPlugins(environmentId: EnvironmentId | null): boolean {
  return usePluginRuntimeContributions(environmentId ?? NO_ENVIRONMENT_ID, "view").some((view) =>
    isPluginRuntimeKind(view, ...THREAD_DETAILS_KINDS),
  );
}

/** A server thread's details, owned by the thread while it is readable and current. */
export function ThreadDetailsSheet(
  props: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>,
) {
  const environmentId = EnvironmentId.make(props.route.params.environmentId);
  const threadId = ThreadId.make(props.route.params.threadId);
  const thread = useThreadShell(scopeThreadRef(environmentId, threadId));
  const project = useProject(thread ? scopeProjectRef(environmentId, thread.projectId) : null);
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
 * A draft's details. It has no server thread yet, so its project owns the views, as on web, and
 * the working directory is the one the draft will start in.
 */
export function DraftThreadDetailsSheet(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly projectId: string;
    readonly workingDirectory: string | null;
  }>,
) {
  const { params } = props.route;
  const environmentId = EnvironmentId.make(params.environmentId);
  const project = useProject(scopeProjectRef(environmentId, ProjectId.make(params.projectId)));
  return (
    <ThreadDetailsContent
      environmentId={environmentId}
      owner={threadDetailsOwner({ kind: "draft", environmentId, projectId: params.projectId })}
      data={threadDetailsViewData({ project, worktreePath: params.workingDirectory })}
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
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports land after renders, so they read the page shown then
  useLayoutEffect(() => {
    currentPage.current = page;
  });
  const [kept, setKept] = useState<OriginalReport | null>(null);
  const [rowsHeight, setRowsHeight] = useState<number>();
  const drawn = builtInDetailsLayout(page, kept);
  const rows = [
    { key: "project", label: gt`Project`, value: data.projectName },
    { key: "cwd", label: gt`Working directory`, value: data.workingDirectory },
  ].filter((row): row is typeof row & { value: string } => row.value !== null);
  const builtIn =
    rows.length > 0 ? (
      <View onLayout={(event) => setRowsHeight(Math.ceil(event.nativeEvent.layout.height))}>
        <ListSection separated>
          {rows.map((row) => (
            <View
              key={row.key}
              accessible
              accessibilityLabel={`${row.label}, ${row.value}`}
              className="justify-center gap-0.5 px-4 py-2"
              style={{ minHeight: ROW_MIN_HEIGHT.item }}
            >
              <Text textRole="footnote" className="text-foreground-muted">
                {row.label}
              </Text>
              <Text selectable className="text-foreground">
                {row.value}
              </Text>
            </View>
          ))}
        </ListSection>
      </View>
    ) : null;

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Thread details`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          className="flex-1 bg-screen"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            gap: 12,
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: Math.max(insets.bottom, 18) + 18,
          }}
        >
          {drawn.mode === "inline" ? builtIn : null}
          {mount !== null && page !== null ? (
            <View>
              <PluginRuntimeView
                // A new owner, admitted release or grant is a new page.
                key={page}
                environmentId={environmentId}
                mount={mount}
                handlers={{
                  ...bridge.handlers,
                  ...capabilityHandlers(mount, preferences.services),
                }}
                viewPreferences={preferences.snapshot}
                label={gt`Thread details`}
                fitContent
                viewData={data}
                {...(rowsHeight === undefined ? {} : { originalHeight: rowsHeight })}
                onOriginal={(placement) =>
                  setKept((last) => applyOriginalReport(last, currentPage.current, page, placement))
                }
                onFailed={() => setKept((last) => forgetOriginalReport(last, page))}
              />
              {drawn.mode === "over" ? (
                <View style={{ position: "absolute", top: drawn.top, left: 0, right: 0 }}>
                  {builtIn}
                </View>
              ) : null}
            </View>
          ) : null}
          {props.missing ? (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {gt`This thread isn't available.`}
            </Text>
          ) : null}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
