import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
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
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { parseUrl } from "@t3tools/shared/url";
import { useMessages } from "gt-react-native";
import { useContext, useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { composerPullRequests } from "../../state/pull-requests";
import { projectCode } from "../../state/projectCode";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { useFeatureBridge } from "../plugins/useFeatureBridge";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions";
import {
  pullRequestTarget,
  usePullRequestDiff,
  type PullRequestDiffParams,
} from "./usePullRequestDiff";

type Params = PullRequestDiffParams & {
  readonly contributionId: string;
  readonly title: string;
};

/** A plugin's pull request code view, such as PR Lens, over this client's own review data. */
export function PullRequestCodeViewRouteScreen({ route }: StaticScreenProps<Params>) {
  const { params } = route;
  const navigation = useNavigation();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const environmentId = EnvironmentId.make(params.environmentId);
  const target = pullRequestTarget(params);
  const detail = useEnvironmentQuery(composerPullRequests.detail(target)).data;
  const terminology = sourceControlClients.get(
    (detail ?? params.initialSummary)?.provider,
  ).changeRequest;
  const diff = usePullRequestDiff(params, terminology);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useAtomValue(projectCode.query.permissionAtom(environmentId));
  const canQuery = canRead && config?.environment.capabilities.projectCode === true;
  const fetchContents = useAtomCommand(composerPullRequests.diffFileContents, {
    reportFailure: false,
  });
  const files = diff.parsed.kind === "files" ? diff.parsed.files : [];
  const commitOid = params.commit ?? null;
  const headOid = detail?.headSha ?? null;
  const activity = useEnvironmentQuery(composerPullRequests.activity(target)).data;
  // The review's thread, by the rule web uses: the thread the reader came from while it links this
  // pull request, else one this client knows that does, such as the thread that opened it. The
  // one it resolved to is kept, so the view's thread does not move under the reader.
  const host = params.host ?? (detail ? parseUrl(detail.url)?.host : undefined);
  const [resolved, setResolved] = useState<string | null>(null);
  const threadId = useAtomValue(environmentThreadShells.threadShellsAtom, (threads) =>
    pullRequestLinkedThread({
      environmentId: params.environmentId,
      pullRequest: {
        projectId: params.projectId,
        host,
        repository: params.repository,
        number: params.number,
      },
      opener:
        params.linkedThreadId === undefined
          ? null
          : { environmentId: params.environmentId, threadId: params.linkedThreadId },
      prior: resolved,
      threads,
    }),
  );
  if (threadId !== resolved) setResolved(threadId);
  // The view calls only its own plugin: in this pull request's project, and in that thread.
  const review = { environmentId: params.environmentId, projectId: params.projectId, threadId };
  const { contributions } = usePluginRuntimeSelection(environmentId);
  const bridge = useFeatureBridge(
    review,
    pullRequestCodeViewRelease(config, params.environmentId, contributions, params.contributionId),
  );

  const mount = pullRequestCodeViewMount({
    contributionId: params.contributionId,
    environmentId: params.environmentId,
    url: detail?.url,
    title: detail?.title,
    description: detail?.body,
    headOid,
    commitOid,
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
      commitOid,
      headOid,
      readChangedFile: async (path, signal) => {
        const file = files.find((entry) => entry.changeType !== "deleted" && entry.path === path);
        if (!file) return null;
        const result = await fetchContents(
          { ...target, input: pullRequestFileContentsInput(target.input, commitOid, file) },
          { signal },
        );
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
        return { text: result.value.newContents, newObjectId: file.newObjectId };
      },
      isShown: () => navigation.isFocused(),
      reveal: async (path, position) => {
        const reveal = pullRequestRevealTarget(files, path, position);
        if (reveal.status !== "accepted") return reveal.status;
        navigation.dispatch(
          StackActions.push("PullRequestFile", {
            ...params,
            path: reveal.path,
            ...(reveal.focus ? { focus: reveal.focus } : {}),
          }),
        );
        return "accepted";
      },
      projectCode: {
        freshness: config?.environment.capabilities.projectCodeFreshness === true,
        affected: config?.environment.capabilities.projectCodeAffected === true,
        query: (query, signal) =>
          readProjectCodeForCodeView({
            registry,
            atom: projectCode.query({
              environmentId,
              input: { projectId: target.input.projectId, query },
            }),
            signal,
            permitted: () => registry.get(projectCode.query.permissionAtom(environmentId)),
            describe: (error) => errorDisplayMessage(error, m),
          }),
      },
      readFeature: readCodeViewFeature(bridge.handlers["feature.invoke"], review),
    }),
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={params.title} onBack={() => navigation.goBack()} />
      {!detail || (diff.parsed.kind === "empty" && diff.isPending) ? null : (
        <PluginRuntimeView
          // A new head or commit is a new mount: no answer read at the old one reaches the new page.
          // More files, a grant, the plugin's reads or the linked thread reach the mounted page as
          // data instead, so the reader keeps what they had selected in it.
          key={`${params.contributionId}:${headOid ?? ""}:${commitOid ?? ""}`}
          environmentId={environmentId}
          mount={mount}
          codeView={mount}
          handlers={handlers}
          label={params.title}
        />
      )}
    </View>
  );
}
