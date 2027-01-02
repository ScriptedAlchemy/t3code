import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  PULL_REQUEST_CODE_VIEW_READ_DEADLINE_MS,
  pullRequestCodeViewReads,
  pullRequestRevisionFile,
  readProjectCodeForCodeView,
} from "@t3tools/client-runtime/pluginRuntime/pullRequestCodeView";
import type { FileDiffContentsLoader, FileDiffMetadata } from "@pierre/diffs";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ProjectCodeQuery } from "@t3tools/contracts/projectCode";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { FeatureClientProvider, useFeatureClient } from "@t3tools/plugin-api/feature-client";
import type {
  PullRequestCodePathOptions,
  PullRequestCodePosition,
  PullRequestCodeRevealResult,
  PullRequestCodeViewProps,
  PullRequestFeatureContext,
  PullRequestRead,
  PullRequestRevisionFile,
} from "@t3tools/plugin-api/ui";
import type { RegisteredPullRequestCodeView } from "@t3tools/plugin-api/ui-registry";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react";
import { useContext, useInsertionEffect, useRef, useState } from "react";

import { HostFeatureClientProvider } from "~/federation/featureClient";
import { unavailableFeatureClient } from "~/federation/unavailableFeatureClient";
import { useStableCallback } from "~/hooks/useStableCallback";
import { resolveFileDiffPath } from "~/lib/diffRendering";
import { environmentThreadShells } from "~/state/threads";
import { projectCode } from "~/state/projectCode";
import { serverEnvironment } from "~/state/server";
import { pullRequestFeatureScope } from "./pullRequestDetail.logic";

const decodeQuery = Schema.decodeUnknownOption(ProjectCodeQuery, { onExcessProperty: "error" });

export function ActiveReviewLayout({
  layout,
  reference,
  loadedFiles,
  loadDiffFiles,
  onRevealLocation,
  threadRef,
  ...props
}: Omit<PullRequestCodeViewProps, "revealLocation" | "readRevisionFile" | "environmentId"> & {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly loadedFiles: ReadonlyArray<FileDiffMetadata>;
  readonly loadDiffFiles: FileDiffContentsLoader;
  readonly layout: RegisteredPullRequestCodeView;
  readonly threadRef: ScopedThreadRef | null;
  readonly onRevealLocation: (
    path: string,
    position: PullRequestCodePosition | undefined,
    signal: AbortSignal,
    options?: PullRequestCodePathOptions,
  ) => Promise<PullRequestCodeRevealResult>;
}) {
  const m = useMessages();
  const linked = threadRef?.environmentId === props.environmentId ? threadRef : null;
  const host = reference.host ?? (URL.canParse(props.url) ? new URL(props.url).host : null);
  // A review opened from the list is linked to the thread that opened its pull request, when this
  // client knows one. The thread it resolved to is kept, so it does not move under the reader.
  const [resolved, setResolved] = useState<string | null>(null);
  const threadId = useAtomValue(environmentThreadShells.threadShellsAtom, (threads) =>
    host === null
      ? null
      : (pullRequestFeatureScope(
          props.environmentId,
          { ...reference, host },
          linked,
          threads,
          resolved,
        )?.threadId ?? null),
  );
  if (threadId !== resolved) setResolved(threadId);
  const scope =
    threadId === null
      ? null
      : { environmentId: props.environmentId, projectId: reference.projectId, threadId };
  const registry = useContext(RegistryContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canRead = useAtomValue(projectCode.query.permissionAtom(props.environmentId));
  const canQuery = canRead && config?.environment.capabilities.projectCode === true;
  const lifetime = useRef<AbortSignal | null>(null);
  const latestReveal = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revoke retained callbacks before another review's layout effects run
  useInsertionEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller.signal;
    return () => {
      controller.abort();
      latestReveal.current?.abort();
    };
  }, []);
  const readRevisionFile = useStableCallback(
    async (path: string): Promise<PullRequestRevisionFile> => {
      const signal = lifetime.current;
      if (!signal || signal.aborted) return { status: "inactive" };
      const file = loadedFiles.find(
        (entry) => entry.type !== "deleted" && resolveFileDiffPath(entry) === path,
      );
      if (!file) return { status: "unavailable" };
      try {
        const { newFile } = await loadDiffFiles(file);
        if (signal.aborted) return { status: "inactive" };
        // A whole-PR file read follows the current head. Its lines are trusted only while the
        // bytes still match the Git object in the displayed patch.
        return pullRequestRevisionFile({
          text: newFile.contents,
          newObjectId: file.newObjectId,
          commitOid: props.commitOid,
          headOid: props.headOid,
        });
      } catch {
        return { status: signal.aborted ? "inactive" : "failed" };
      }
    },
  );
  const revealLocation = useStableCallback<
    Parameters<PullRequestCodeViewProps["revealLocation"]>,
    Promise<PullRequestCodeRevealResult>
  >((path, position, options) => {
    if (!lifetime.current || lifetime.current.aborted) return Promise.resolve({ status: "stale" });
    latestReveal.current?.abort();
    const request = new AbortController();
    latestReveal.current = request;
    return onRevealLocation(path, position, request.signal, options);
  });
  const queryProjectCode = useStableCallback<
    Parameters<PullRequestRead>,
    ReturnType<PullRequestRead>
  >(async (input, signal) => {
    const active = lifetime.current;
    if (!active || active.aborted || signal.aborted) return { ok: false, code: "cancelled" };
    if (!canQuery) return { ok: false, code: "forbidden" };
    const parsed = decodeQuery(input);
    if (parsed._tag === "None") return { ok: false, code: "invalid-input" };
    const query = parsed.value;
    const target = {
      environmentId: props.environmentId,
      input: {
        projectId: reference.projectId,
        // Only the thread the review was opened from lends its checkout, as before.
        ...(linked && scope?.threadId === linked.threadId ? { threadId: linked.threadId } : {}),
        query,
      },
    };
    if (query.operation === "freshness" && !config?.environment.capabilities.projectCodeFreshness)
      return { ok: false, code: "incompatible" };
    if (query.operation === "affected" && !config?.environment.capabilities.projectCodeAffected)
      return { ok: false, code: "incompatible" };
    return readProjectCodeForCodeView({
      registry,
      atom: projectCode.query(target),
      signal: AbortSignal.any([active, signal]),
      permitted: () => registry.get(projectCode.query.permissionAtom(props.environmentId)),
      describe: (error) => errorDisplayMessage(error, m),
    });
  });
  const view = {
    ...props,
    readRevisionFile,
    revealLocation,
    queryProjectCode: canQuery ? queryProjectCode : undefined,
  };
  // A review linked to no thread still belongs to its project, where its layout reads its own plugin.
  const owner = scope ?? { environmentId: props.environmentId, projectId: reference.projectId };
  return (
    <HostFeatureClientProvider pluginId={layout.pluginId} key={JSON.stringify(owner)} scope={owner}>
      <ReviewLayoutWithReads
        {...view}
        layout={layout}
        scope={{ ...owner, threadId: scope?.threadId ?? null }}
      />
    </HostFeatureClientProvider>
  );
}

function ReviewLayoutWithReads({
  layout,
  scope,
  ...props
}: PullRequestCodeViewProps & {
  readonly layout: RegisteredPullRequestCodeView;
  readonly scope: PullRequestFeatureContext["scope"];
}) {
  const client = useFeatureClient();
  const config = useAtomValue(
    serverEnvironment.configValueAtom(EnvironmentId.make(scope.environmentId)),
  );
  const operations: PullRequestFeatureContext["operations"] = pullRequestCodeViewReads({
    featurePlugins: config?.featurePlugins,
    scope,
    own: (pluginId) => pluginId === layout.pluginId,
    available: (identity, operation, target) =>
      client.availability(identity, operation, target).available,
  }).map(({ operation, scope: target }) => {
    const { pluginId, releaseId, hostApiVersion, ...declared } = operation;
    return {
      ...operation,
      read: (input: unknown, signal: AbortSignal) =>
        client.invoke(
          { pluginId, releaseId, hostApiVersion },
          { ...declared, input: Schema.Unknown, output: Schema.Unknown, error: Schema.Never },
          input,
          { scope: target, signal, deadlineMs: PULL_REQUEST_CODE_VIEW_READ_DEADLINE_MS },
        ),
    };
  });
  const rendered = <layout.Component {...props} featureContext={{ scope, operations }} />;
  // Without a thread the layout's own feature client stays closed, as it was before such a review
  // had reads: it reaches only the reads listed for it.
  return scope.threadId === null ? (
    <FeatureClientProvider client={unavailableFeatureClient}>{rendered}</FeatureClientProvider>
  ) : (
    rendered
  );
}
