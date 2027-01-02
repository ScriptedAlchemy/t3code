import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestCodeViewFeatureContext,
  pullRequestCodeViewHandlers,
  pullRequestCodeViewMount,
  pullRequestCodeViewRelease,
  pullRequestFileContentsInput,
  pullRequestLinkedThread,
  pullRequestRevealTarget,
  readCodeViewFeature,
  readProjectCodeForCodeView,
} from "@t3tools/client-runtime/pluginRuntime/pullRequestCodeView";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { parseUrl } from "@t3tools/shared/url";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { pullRequests } from "../../state/forge.ts";
import { projectCode } from "../../state/projectCode.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions.ts";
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
  // The review's thread, by the rule web uses: the thread the reader came from while it links this
  // pull request, else one this client knows that does, such as the thread that opened it. The
  // one it resolved to is kept, so the view's thread does not move under the reader.
  const host = params.host ?? (detail ? parseUrl(detail.url)?.host : undefined);
  const [resolved, setResolved] = useState<string | null>(null);
  const threadId = useAtomValue(environmentThreadShells.threadShellsAtom, (threads) =>
    pullRequestLinkedThread({
      environmentId,
      pullRequest: {
        projectId: params.projectId,
        host,
        repository: params.repository,
        number: params.number,
      },
      opener:
        params.linkedThreadId === undefined
          ? null
          : { environmentId, threadId: params.linkedThreadId },
      prior: resolved,
      threads,
    }),
  );
  if (threadId !== resolved) setResolved(threadId);
  // The view calls only its own plugin: in this pull request's project, and in that thread.
  const review = { environmentId, projectId: params.projectId, threadId };
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const bridge = useFeatureBridge(
    review,
    pullRequestCodeViewRelease(config, environmentId, contributions, params.contributionId),
  );

  const mount = pullRequestCodeViewMount({
    contributionId: params.contributionId,
    environmentId,
    url: detail?.url,
    title: detail?.title,
    description: detail?.body,
    headOid,
    commitOid: null,
    files,
    hasMoreFiles: diff.nextCursor !== null,
    reviewThreads: activity?.reviewThreads ?? [],
    reviewThreadsTruncated: activity?.reviewThreadsTruncated === true,
    canQueryProjectCode: canQuery,
    featureContext: pullRequestCodeViewFeatureContext(bridge.context, params.contributionId),
    feature: bridge.context,
  });
  const handlers = {
    ...bridge.handlers,
    ...pullRequestCodeViewHandlers({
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
      isShown: () => navigation.isFocused(),
      reveal: async (path, position) => {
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
      readFeature: readCodeViewFeature(bridge.handlers["feature.invoke"], review),
    }),
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: params.contributionTitle, subtitle: `#${params.number}` }} />
      {!detail || (diff.parsed.kind === "empty" && diff.pending) ? null : (
        <PluginRuntimeView
          // A new head is a new mount: no answer read at the old one reaches the new page. More
          // files, a grant, the plugin's reads or the linked thread reach the mounted page as data
          // instead, so the reader keeps what they had selected in it.
          key={`${params.contributionId}:${headOid ?? ""}`}
          environmentId={environmentId}
          mount={mount}
          codeView={mount}
          handlers={handlers}
          label={params.contributionTitle}
        />
      )}
    </View>
  );
}
