import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestCodeViewHandlers,
  pullRequestCodeViewMount,
  pullRequestFileContentsInput,
  pullRequestRevealTarget,
  readProjectCodeForCodeView,
} from "@t3tools/client-runtime/pluginRuntime/pullRequestCodeView";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { projectCode } from "../../state/projectCode.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { pullRequestTarget, usePullRequestDiff } from "./pullRequestDiff.ts";

/** A plugin's pull request code view, such as PR Lens, over this client's own review data. */
export function PullRequestCodeViewScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["PullRequestCodeView"];
  const { environmentId } = params;
  const target = pullRequestTarget(params);
  const detail = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(target)), () => null);
  const diff = usePullRequestDiff(params);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useAtomValue(projectCode.query.permissionAtom(environmentId));
  const canQuery = canRead && config?.environment.capabilities.projectCode === true;
  const files = diff.parsed.kind === "files" ? diff.parsed.files : [];
  const headOid = detail?.headSha ?? null;
  const activity = AsyncResult.getOrElse(useAtomValue(pullRequests.activity(target)), () => null);

  const mount = pullRequestCodeViewMount({
    contributionId: params.contributionId,
    environmentId,
    url: detail?.url,
    headOid,
    commitOid: null,
    files,
    hasMoreFiles: diff.nextCursor !== null,
    reviewThreads: activity?.reviewThreads ?? [],
    reviewThreadsTruncated: activity?.reviewThreadsTruncated === true,
    canQueryProjectCode: canQuery,
  });
  const handlers = pullRequestCodeViewHandlers({
    commitOid: null,
    headOid,
    readChangedFile: async (path, signal) => {
      const file = files.find((entry) => entry.changeType !== "deleted" && entry.path === path);
      if (!file) return null;
      const result = await runAtomCommand(
        appAtomRegistry,
        pullRequests.diffFileContents,
        { ...target, input: pullRequestFileContentsInput(target.input, null, file) },
        { reportFailure: false, signal },
      );
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      return { text: result.value.newContents, newObjectId: file.newObjectId };
    },
    reveal: async (path, position) => {
      // A page still answering while Back removes this screen, or while a diff covers it, must
      // not push a diff: Back would seem to go forward, and diffs would stack under the one shown.
      if (!navigation.isFocused()) return "stale";
      const reveal = pullRequestRevealTarget(files, path, position);
      if (reveal.status !== "accepted") return reveal.status;
      navigation.push("PullRequestDiff", {
        ...params,
        path: reveal.path,
        ...(reveal.focus ? { focus: reveal.focus } : {}),
      });
      return "accepted";
    },
    projectCode: {
      freshness: config?.environment.capabilities.projectCodeFreshness === true,
      affected: config?.environment.capabilities.projectCodeAffected === true,
      query: (query, signal) =>
        readProjectCodeForCodeView({
          registry: appAtomRegistry,
          atom: projectCode.query({
            environmentId,
            input: { projectId: target.input.projectId, query },
          }),
          signal,
          permitted: () => appAtomRegistry.get(projectCode.query.permissionAtom(environmentId)),
          describe: (error) => errorDisplayMessage(error, m),
        }),
    },
    readFeature: async () => ({ ok: false, code: "forbidden" }),
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: params.contributionTitle, subtitle: `#${params.number}` }} />
      {!detail || (diff.parsed.kind === "empty" && diff.pending) ? null : (
        <PluginRuntimeView
          // A new head, grant or file page is a new mount: the page never sees stale review data.
          key={`${params.contributionId}:${headOid ?? ""}:${canQuery}:${files.length}`}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers}
          label={params.contributionTitle}
        />
      )}
    </View>
  );
}
