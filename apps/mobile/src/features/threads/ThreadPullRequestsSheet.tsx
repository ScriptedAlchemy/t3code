import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { LegendList } from "@legendapp/list/react-native";
import { useGT, select } from "gt-react-native";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { useMemo } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useThreadSelection } from "../../state/use-thread-selection";
import {
  LinkedPullRequestRow,
  linkedPullRequestKey,
  useLinkedPullRequestLines,
} from "./LinkedPullRequestList";
import { useLinkedItemsPlugins } from "./useLinkedItemsPlugins";
import { useLinkedPullRequestActions } from "./useLinkedPullRequestActions";

export function ThreadPullRequestsSheet(
  _props: StaticScreenProps<{ readonly environmentId: string; readonly threadId: string }>,
) {
  const navigation = useNavigation();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedThread, selectedThreadProject, selectedEnvironmentRuntime } =
    useThreadSelection();
  const linked = useLinkedPullRequestLines(selectedThread, selectedEnvironmentRuntime);
  const plugins = useLinkedItemsPlugins(selectedThread, linked);
  const { lines } = plugins;
  const openCount = useMemo(
    () =>
      linked.filter((line) => line.link.snapshot === null || line.link.snapshot.state === "open")
        .length,
    [linked],
  );
  const openPullRequest = useOpenPullRequest({
    context: selectedThread ?? undefined,
  });
  const actions = useLinkedPullRequestActions({
    thread: selectedThread,
    project: selectedThreadProject,
    runtime: selectedEnvironmentRuntime,
  });
  const rowInputs = { lines, actions };
  const term = changeRequestTermKind(actions.terminology);
  const title = gt`${select(
    { term },
    {
      mr: "Linked merge requests",
      cr: "Linked change requests",
      other: "Linked pull requests",
    },
  )}`;

  const content = (
    <View className="flex-1 bg-screen">
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling. */}
      <LegendList
        data={lines}
        keyExtractor={linkedPullRequestKey}
        extraData={rowInputs}
        renderItem={({ item, index }) => (
          <LinkedPullRequestRow
            line={item}
            separator={index < lines.length - 1}
            surfaceClassName="text-screen"
            openPullRequest={openPullRequest}
            actions={actions}
          />
        )}
        estimatedItemSize={88}
        recycleItems
        alwaysBounceVertical
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingBottom: Math.max(insets.bottom, 18) + 18,
          paddingHorizontal: 8,
        }}
        ListHeaderComponent={
          linked.length > 0 ? (
            <>
              {plugins.strip}
              <Text className="px-4 pt-2 pb-1 text-xs text-foreground-muted">
                {gt`${{ open: openCount }} open · ${{ linked: linked.length }} linked`}
              </Text>
            </>
          ) : null
        }
        ListEmptyComponent={
          // When a plugin filters out every row, its strip says so; the thread still has links.
          linked.length > 0 ? null : (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {gt`${select(
                { term },
                {
                  mr: "No linked merge requests.",
                  cr: "No linked change requests.",
                  other: "No linked pull requests.",
                },
              )}`}
            </Text>
          )
        }
      />
    </View>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={title}
        onClose={() => navigation.goBack()}
        actions={
          actions.canLink
            ? [
                {
                  accessibilityLabel: gt`${select(
                    { term },
                    {
                      mr: "Link merge request",
                      cr: "Link change request",
                      other: "Link pull request",
                    },
                  )}`,
                  icon: "plus",
                  onPress: actions.promptLink,
                },
              ]
            : undefined
        }
      />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
