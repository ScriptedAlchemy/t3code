import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestCodeViewHandlers,
  pullRequestCodeViewMount,
  pullRequestFileContentsInput,
  pullRequestRevealTarget,
  readProjectCodeForCodeView,
} from "@t3tools/client-runtime/pluginRuntime/pullRequestCodeView";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useContext } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { composerPullRequests } from "../../state/pull-requests";
import { projectCode } from "../../state/projectCode";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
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

  const mount = pullRequestCodeViewMount({
    contributionId: params.contributionId,
    environmentId: params.environmentId,
    url: detail?.url,
    headOid,
    commitOid,
    files,
    hasMoreFiles: diff.nextCursor !== null,
    reviewThreads: activity?.reviewThreads ?? [],
    reviewThreadsTruncated: activity?.reviewThreadsTruncated === true,
    canQueryProjectCode: canQuery,
  });

  const handlers = pullRequestCodeViewHandlers({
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
    reveal: async (path, position) => {
      // A page still answering while Back removes this screen, or while a diff covers it, must
      // not push a diff: Back would seem to go forward, and diffs would stack under the one shown.
      if (!navigation.isFocused()) return "stale";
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
    readFeature: async () => ({ ok: false, code: "forbidden" }),
  });

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={params.title} onBack={() => navigation.goBack()} />
      {!detail || (diff.parsed.kind === "empty" && diff.isPending) ? null : (
        <PluginRuntimeView
          // A new head, grant or file page is a new mount: the page never sees stale review data.
          key={`${params.contributionId}:${headOid ?? ""}:${commitOid ?? ""}:${canQuery}:${files.length}`}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers}
          label={params.title}
        />
      )}
    </View>
  );
}
