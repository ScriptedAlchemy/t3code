import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestCodeViewHandlers,
  readProjectCodeForCodeView,
} from "@t3tools/client-runtime/pluginRuntime/pullRequestCodeView";
import type { PullRequestCodeViewMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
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

  const mount: PullRequestCodeViewMount = {
    surface: "pull-request.code-view",
    contributionId: params.contributionId,
    props: {
      environmentId: params.environmentId,
      url: detail?.url ?? "",
      headOid,
      commitOid,
      files: files.map((file) => ({
        path: file.path,
        ...(file.changeType === "deleted" ? { pathSide: "left" as const } : {}),
        additions: file.additions,
        deletions: file.deletions,
        unresolvedThreads: 0,
      })),
      hasMoreFiles: diff.nextCursor !== null,
      reviewThreadsTruncated: false,
    },
    // A review here names no linked thread, so no thread-scoped plugin read has an owner.
    featureContext: null,
    canQueryProjectCode: canQuery,
  };

  const handlers = pullRequestCodeViewHandlers({
    commitOid,
    headOid,
    readChangedFile: async (path, signal) => {
      const file = files.find((entry) => entry.changeType !== "deleted" && entry.path === path);
      if (!file) return null;
      const result = await fetchContents(
        {
          ...target,
          input: {
            ...target.input,
            ...(params.commit ? { commit: params.commit } : {}),
            changeType: file.changeType,
            oldPath: file.previousPath ?? file.path,
            newPath: file.path,
          },
        },
        { signal },
      );
      if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      return { text: result.value.newContents, newObjectId: undefined };
    },
    reveal: async (path, position) => {
      if (!files.some((file) => file.path === path)) return "unavailable";
      if (position && (!Number.isInteger(position.line) || position.line < 1))
        return "invalid-line";
      navigation.dispatch(
        StackActions.push("PullRequestFile", {
          ...params,
          path,
          ...(position
            ? {
                focus: {
                  side: position.side === "left" ? "old" : "new",
                  start: position.line,
                  end: position.line,
                },
              }
            : {}),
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
      {diff.parsed.kind === "empty" && diff.isPending ? null : (
        <PluginRuntimeView
          key={`${params.contributionId}:${headOid ?? ""}:${commitOid ?? ""}`}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers}
          label={params.title}
        />
      )}
    </View>
  );
}
