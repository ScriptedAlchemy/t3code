import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type {
  OrchestrationV2TurnItem,
  PreviewSessionSnapshot,
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import {
  workspaceResourceKey,
  type WorkspaceResource,
  type WorkspaceResourceViewProps,
} from "@t3tools/plugin-api/ui";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toolCallDiff } from "~/lib/toolCallDiff";
import { randomUUID } from "~/lib/utils";
import { useThreadPreviewState } from "~/previewStateStore";
import { refreshDeviceHubAccess, useDeviceHubAccess, useDeviceState } from "~/state/device";
import { useProject, useQuietThreadProjection, useThreadStatus } from "~/state/entities";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { refreshPreviewStreamAccess, usePreviewStreamAccess } from "~/state/previewStream";
import { useTurnItemDetail } from "~/state/queries";
import { CommandOutputPanel, useCommandOutputStreaming } from "../chat/CommandOutputPanel";
import ReadOnlySourcePreview from "../files/ReadOnlySourcePreview";
import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { usePreviewSession } from "../preview/usePreviewSession";
import { WorkspaceMediaView } from "./WorkspaceMediaView";
import { browserWorkspaceMediaSource, deviceWorkspaceMediaSource } from "./workspaceMediaSources";
import { useWorkspaceHost } from "./workspaceHostContext";

interface TextSnapshot {
  readonly text: string;
  readonly truncated: boolean;
}

function useObservation(
  props: WorkspaceResourceViewProps,
  label: string,
  snapshot: TextSnapshot | null,
  selectionText: string | null,
) {
  const host = useWorkspaceHost();
  const notify = useStableCallback(
    (observation: Parameters<NonNullable<typeof props.onObservationChange>>[0]) => {
      props.onObservationChange?.(observation);
    },
  );
  const [resource] = useState(props.resource);
  const { captures, connection } = host;
  const canCapture = host.canCapture && (resource.kind !== "file" || host.canReadFiles);
  const text = snapshot?.text;
  const truncated = snapshot?.truncated ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the exact mounted view with the host capture owner and revokes it on revision, selection or lifetime changes
  useEffect(() => {
    if (text === undefined || !connection || !canCapture) {
      notify(null);
      return;
    }
    const capture = captures.capture({
      id: randomUUID(),
      resource,
      label,
      text: selectionText ?? text,
      ...(selectionText === null ? {} : { selectionText }),
      truncated: selectionText === null && truncated,
      connection,
    });
    notify(capture?.observation ?? null);
    return () => {
      if (capture) captures.revoke(capture.observation.id);
      notify(null);
    };
  }, [captures, canCapture, connection, resource, label, text, truncated, selectionText, notify]);
}

export function WorkspaceSourceSnapshot(
  props: WorkspaceResourceViewProps & {
    readonly name: string;
    readonly label: string;
    readonly snapshot: TextSnapshot;
    readonly projectId?: ProjectId | undefined;
  },
) {
  const [held, setHeld] = useState(props.snapshot);
  if (
    props.live === true &&
    (held.text !== props.snapshot.text || held.truncated !== props.snapshot.truncated)
  ) {
    setHeld(props.snapshot);
  }
  const snapshot = held;
  const [selection, setSelection] = useState<{ source: string; text: string | null }>({
    source: snapshot.text,
    text: null,
  });
  if (selection.source !== snapshot.text) setSelection({ source: snapshot.text, text: null });
  const selectedText = selection.source === snapshot.text ? selection.text : null;
  useObservation(props, props.label, snapshot, selectedText);
  const onSelectionChange = useStableCallback((text: string | null) => {
    setSelection((current) =>
      current.source === snapshot.text && current.text === text
        ? current
        : { source: snapshot.text, text },
    );
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b px-3 py-2 text-xs text-muted-foreground">{props.label}</div>
      {snapshot.truncated ? (
        <p className="px-3 py-1 text-xs text-muted-foreground">
          <T>Only part of this content is available.</T>
        </p>
      ) : null}
      <ReadOnlySourcePreview
        name={props.name}
        viewScope={{
          environmentId: props.resource.environmentId,
          projectId: props.projectId ?? null,
          threadId: props.resource.threadId,
        }}
        text={snapshot.text}
        onSelectionChange={onSelectionChange}
        initialLine={props.resource.kind === "file" ? props.resource.line : undefined}
      />
    </div>
  );
}

function FileResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "file" }>;
    readonly cwd: string;
    readonly projectId: ProjectId;
  },
) {
  const query = useProjectFileQuery(
    props.resource.environmentId as EnvironmentId,
    props.cwd,
    props.resource.path,
  );
  return <WorkspaceFileContent {...props} query={query} />;
}

export function WorkspaceFileContent({
  query,
  ...props
}: WorkspaceResourceViewProps & {
  readonly resource: Extract<WorkspaceResource, { kind: "file" }>;
  readonly query: {
    readonly data: { readonly contents: string; readonly truncated: boolean } | null;
    readonly isFile: boolean;
    readonly error: string | null;
    readonly isPending: boolean;
  };
}) {
  const gt = useGT();
  const available =
    query.data && query.isFile
      ? { text: query.data.contents, truncated: query.data.truncated }
      : null;
  const [held, setHeld] = useState(available);
  if (
    available &&
    (props.live === true || held === null) &&
    (held?.text !== available.text || held.truncated !== available.truncated)
  )
    setHeld(available);
  if (!held)
    return (
      <ResourceNotice>
        {query.isPending ? gt`Loading file…` : (query.error ?? gt`File unavailable`)}
      </ResourceNotice>
    );
  return (
    <>
      {props.live === true && !query.isPending && (!query.isFile || query.error) ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          <T>Couldn't refresh this file. Showing the last loaded snapshot.</T>
        </p>
      ) : null}
      <WorkspaceSourceSnapshot
        {...props}
        name={props.resource.path}
        label={gt`Workspace file snapshot: ${{ path: props.resource.path }}`}
        snapshot={held}
      />
    </>
  );
}

function CommandResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "command" }>;
    readonly item: Extract<ThreadStructureTurnItem, { type: "command_execution" }>;
  },
) {
  const gt = useGT();
  const streaming = useCommandOutputStreaming(props.resource.environmentId as EnvironmentId);
  const label = gt`Command output`;
  if (!streaming) {
    return <LegacyCommandResource {...props} label={label} />;
  }
  return <StreamingCommandResource {...props} label={label} />;
}

function DiffResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "diff" }>;
    readonly item: Extract<ThreadStructureTurnItem, { type: "file_change" }>;
    readonly cwd: string | undefined;
  },
) {
  const detail = useTurnItemDetail(workspaceDiffTarget(props.resource, props.item));
  return <WorkspaceDiffContent {...props} item={detail.data?.item} pending={detail.isPending} />;
}

export function workspaceDiffTarget(
  resource: Extract<WorkspaceResource, { kind: "diff" }>,
  item: Extract<ThreadStructureTurnItem, { type: "file_change" }>,
) {
  return {
    environmentId: resource.environmentId as EnvironmentId,
    threadId: resource.threadId as ThreadId,
    itemId: resource.itemId as TurnItemId,
    revision: turnItemDetailRevision(item),
  };
}

export function WorkspaceDiffContent({
  item,
  pending,
  ...props
}: WorkspaceResourceViewProps & {
  readonly cwd: string | undefined;
  readonly item: OrchestrationV2TurnItem | null | undefined;
  readonly pending: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const diff = item?.type === "file_change" ? toolCallDiff(item, props.cwd, messages) : null;
  const available =
    diff && item?.type === "file_change"
      ? {
          name: item.fileName,
          text:
            diff.patch ?? diff.content.map((part) => `${part.label}\n${part.text}`).join("\n\n"),
          truncated: diff.truncated,
        }
      : null;
  const [held, setHeld] = useState(available);
  if (
    available &&
    (props.live === true || held === null) &&
    (held?.name !== available.name ||
      held.text !== available.text ||
      held.truncated !== available.truncated)
  )
    setHeld(available);
  if (held === null)
    return (
      <ResourceNotice>
        {pending ? <T>Loading activity…</T> : <T>This recorded change is unavailable.</T>}
      </ResourceNotice>
    );
  return (
    <WorkspaceSourceSnapshot
      {...props}
      name={`${held.name}.diff`}
      label={gt`Recorded change: ${{ path: held.name }}`}
      snapshot={held}
    />
  );
}

function LegacyCommandResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "command" }>;
    readonly item: Extract<ThreadStructureTurnItem, { type: "command_execution" }>;
    readonly label: string;
  },
) {
  const detail = useTurnItemDetail(
    props.item.outputOmitted
      ? {
          environmentId: props.resource.environmentId as EnvironmentId,
          threadId: props.resource.threadId as ThreadId,
          itemId: props.resource.itemId as TurnItemId,
          revision: turnItemDetailRevision(props.item),
        }
      : null,
  );
  const item = detail.data?.item?.type === "command_execution" ? detail.data.item : props.item;
  const next =
    item.outputOmitted || item.output === undefined ? null : `${item.input}\n\n${item.output}`;
  const [held, setHeld] = useState(next);
  if (next !== null && next !== held && (props.live === true || held === null)) setHeld(next);
  if (held === null)
    return (
      <ResourceNotice>
        {detail.isPending ? <T>Loading output…</T> : <T>Command output unavailable</T>}
      </ResourceNotice>
    );
  return (
    <WorkspaceSourceSnapshot
      {...props}
      name="command-output.txt"
      label={props.label}
      snapshot={{ text: held, truncated: false }}
    />
  );
}

function StreamingCommandResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "command" }>;
    readonly item: Extract<ThreadStructureTurnItem, { type: "command_execution" }>;
    readonly label: string;
  },
) {
  const [output, setOutput] = useState<TextSnapshot | null>(null);
  const [input, setInput] = useState(props.item.input);
  if (props.live === true && input !== props.item.input) setInput(props.item.input);
  const onOutputChange = useStableCallback((value: TextSnapshot | null) => setOutput(value));
  const label = props.label;
  useObservation(
    props,
    label,
    output ? { text: `${input}\n\n${output.text}`, truncated: output.truncated } : null,
    null,
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3">
      <p className="mb-2 text-xs text-muted-foreground">{label}</p>
      <pre className="mb-3 whitespace-pre-wrap break-all font-mono text-xs">{input}</pre>
      <div className="whitespace-pre-wrap break-all font-mono text-xs">
        <CommandOutputPanel
          environmentId={props.resource.environmentId as EnvironmentId}
          threadId={props.resource.threadId as ThreadId}
          itemId={props.resource.itemId as TurnItemId}
          live={props.live === true}
          onOutputChange={onOutputChange}
        />
      </div>
    </div>
  );
}

function BrowserResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "preview" }>;
  },
) {
  const ref = scopeThreadRef(
    props.resource.environmentId as EnvironmentId,
    props.resource.threadId as ThreadId,
  );
  usePreviewSession(ref);
  const state = useThreadPreviewState(ref);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(ref.environmentId);
  return (
    <WorkspaceBrowserContent
      {...props}
      session={state.sessions[props.resource.tabId]}
      serverEpoch={state.serverEpoch}
      listLoaded={state.listLoaded}
      httpBaseUrl={httpBaseUrl}
      StreamView={BrowserStreamResource}
    />
  );
}

export function WorkspaceBrowserContent({
  session,
  serverEpoch,
  listLoaded,
  httpBaseUrl,
  StreamView,
  ...props
}: WorkspaceResourceViewProps & {
  readonly resource: Extract<WorkspaceResource, { kind: "preview" }>;
  readonly session: PreviewSessionSnapshot | undefined;
  readonly serverEpoch: string | null;
  readonly listLoaded: boolean;
  readonly httpBaseUrl: ReturnType<typeof useEnvironmentHttpBaseUrl>;
  readonly StreamView: typeof BrowserStreamResource;
}) {
  const gt = useGT();
  const [last, setLast] = useState({ epoch: serverEpoch, session });
  if (
    last.epoch !== serverEpoch ||
    (session && (props.live === true || !last.session) && session !== last.session)
  )
    setLast({ epoch: serverEpoch, session });
  const known = last.epoch === serverEpoch ? last.session : session;

  const url = known && known.navStatus._tag !== "Idle" ? known.navStatus.url : props.resource.tabId;
  const pdf = known?.navStatus._tag === "Success" && previewPdfAssetUrl(url, httpBaseUrl) !== null;
  if (known?.runtime === "server" && !pdf)
    return (
      <StreamView
        {...props}
        label={gt`Browser frame: ${{ url }}`}
        serverEpoch={serverEpoch}
        available={session !== undefined}
      />
    );
  return (
    <ResourceNotice>
      {session ? (
        <>
          <p className="break-all">{url}</p>
          <p>
            <T>Open this browser to view or control its existing session.</T>
          </p>
        </>
      ) : (
        <>
          {listLoaded ? (
            <T>This browser session is no longer available.</T>
          ) : (
            <T>Loading screen…</T>
          )}
        </>
      )}
    </ResourceNotice>
  );
}

function BrowserStreamResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "preview" }>;
    readonly label: string;
    readonly serverEpoch: string | null;
    readonly available: boolean;
  },
) {
  const environmentId = props.resource.environmentId as EnvironmentId;
  const access = usePreviewStreamAccess(environmentId, { retry: props.live === true });
  return (
    <WorkspaceMediaView
      key={props.serverEpoch}
      {...props}
      sourceKey={JSON.stringify([props.available, access])}
      source={
        access && props.available
          ? browserWorkspaceMediaSource({
              access,
              threadId: props.resource.threadId,
              tabId: props.resource.tabId,
              onUnauthorized: () => refreshPreviewStreamAccess(environmentId),
            })
          : (_canvas, events) => {
              events.onStatus(props.available ? "connecting" : "unavailable");
              return () => undefined;
            }
      }
    />
  );
}

function DeviceResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "device" }>;
  },
) {
  const gt = useGT();
  const environmentId = props.resource.environmentId as EnvironmentId;
  const resolve = useMessages();
  const { state, loaded } = useDeviceState(environmentId);
  const session = state.sessions.find(
    (candidate) =>
      candidate.threadId === props.resource.threadId &&
      candidate.hostId === props.resource.hostId &&
      candidate.deviceId === props.resource.deviceId &&
      candidate.platform === props.resource.platform,
  );
  const access = useDeviceHubAccess(session ? environmentId : null, props.resource.hostId);
  const host = state.hosts.find((candidate) => candidate.id === props.resource.hostId);
  const [known, setKnown] = useState(session);
  if (session && (props.live === true || !known) && session !== known) setKnown(session);
  if (known)
    return (
      <WorkspaceMediaView
        key={known.openedAt}
        {...props}
        label={gt`Device frame: ${{ name: props.resource.name }}`}
        sourceKey={JSON.stringify([session !== undefined, access, host?.kind])}
        source={
          session && access
            ? deviceWorkspaceMediaSource({
                resolve,
                access,
                platform: session.platform,
                deviceId: session.deviceId,
                serveSimOnly: host?.kind === "simlock",
                onUnauthorized: () => refreshDeviceHubAccess(environmentId),
              })
            : (_canvas, events) => {
                events.onStatus(session ? "connecting" : "unavailable");
                return () => undefined;
              }
        }
      />
    );
  return (
    <ResourceNotice>
      <p>{props.resource.name}</p>
      <p>
        {session || !loaded ? (
          <T>Loading screen…</T>
        ) : (
          <T>This device session is no longer available.</T>
        )}
      </p>
    </ResourceNotice>
  );
}

function ResourceNotice(props: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3 overflow-auto p-4 text-sm text-muted-foreground">
      {props.children}
    </div>
  );
}

export function ReferenceResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "url" | "pull-request" }>;
  },
) {
  const gt = useGT();
  const resource = props.resource;
  const reference =
    resource.kind === "pull-request" ? `${resource.repository} #${resource.number}` : null;
  useObservation(
    props,
    resource.kind === "pull-request" ? gt`Pull request` : gt`URL`,
    { text: reference ? `${reference}\n${resource.url}` : resource.url, truncated: false },
    null,
  );
  return (
    <ResourceNotice>
      {reference ? <p>{reference}</p> : null}
      <p className="break-all">{resource.url}</p>
      <p>
        {resource.kind === "pull-request" ? (
          <T>Open this pull request to explore its review.</T>
        ) : (
          <T>Open this link to explore the page.</T>
        )}
      </p>
    </ResourceNotice>
  );
}

function ScopedResource(props: WorkspaceResourceViewProps) {
  const resource = props.resource;
  const ref = scopeThreadRef(
    resource.environmentId as EnvironmentId,
    resource.threadId as ThreadId,
  );
  const detail = useQuietThreadProjection(ref);
  const status = useThreadStatus(ref);
  const project = useProject(
    detail
      ? scopeProjectRef(ref.environmentId, detail.projection.thread.projectId as ProjectId)
      : null,
  );
  if (status === "deleted")
    return (
      <ResourceNotice>
        <T>This thread is no longer available.</T>
      </ResourceNotice>
    );
  if (!detail)
    return (
      <ResourceNotice>
        <T>Loading activity…</T>
      </ResourceNotice>
    );
  const projection = detail.projection;
  const cwd = projection.thread.worktreePath ?? project?.workspaceRoot;
  const itemId = "itemId" in resource ? resource.itemId : null;
  const item = projection.turnItems.find((candidate) => candidate.id === itemId);
  switch (resource.kind) {
    case "file":
      return cwd ? (
        <FileResource
          {...props}
          resource={resource}
          cwd={cwd}
          projectId={projection.thread.projectId}
        />
      ) : (
        <ResourceNotice>
          <T>The source workspace is unavailable.</T>
        </ResourceNotice>
      );
    case "diff":
      return item?.type === "file_change" ? (
        <DiffResource {...props} resource={resource} item={item} cwd={cwd} />
      ) : (
        <ResourceNotice>
          <T>This recorded change is unavailable.</T>
        </ResourceNotice>
      );
    case "command":
      return item?.type === "command_execution" ? (
        <CommandResource {...props} resource={resource} item={item} />
      ) : (
        <ResourceNotice>
          <T>Command output unavailable</T>
        </ResourceNotice>
      );
    case "preview":
      return <BrowserResource {...props} resource={resource} />;
    case "device":
      return <DeviceResource {...props} resource={resource} />;
    case "url":
    case "pull-request":
      return <ReferenceResource {...props} resource={resource} />;
    case "thread":
    case "runtime-request":
      return (
        <ResourceNotice>
          <T>Open the agent's conversation to explore its work.</T>
        </ResourceNotice>
      );
    case "activity":
      return (
        <ResourceNotice>
          <T>This activity has no supported resource view.</T>
        </ResourceNotice>
      );
  }
}

export function WorkspaceResourceView(props: WorkspaceResourceViewProps) {
  return (
    <WorkspaceResourceFrame {...props}>
      <ScopedResource key={workspaceResourceKey(props.resource)} {...props} />
    </WorkspaceResourceFrame>
  );
}

export function WorkspaceResourceFrame(
  props: WorkspaceResourceViewProps & { readonly children: ReactNode },
) {
  const host = useWorkspaceHost();
  const gt = useGT();
  let content: ReactNode;
  if (!host.resourceAllowed(props.resource)) {
    content = (
      <ResourceNotice>
        <T>This resource is outside the active workspace.</T>
      </ResourceNotice>
    );
  } else if (props.resource.kind === "file" && !host.canReadFiles) {
    content = <ResourceNotice>{gt`File unavailable`}</ResourceNotice>;
  } else if (
    (props.resource.kind === "preview" || props.resource.kind === "device") &&
    !host.canReadScreens
  ) {
    content = (
      <ResourceNotice>
        <T>This screen is unavailable. Open its existing session to continue.</T>
      </ResourceNotice>
    );
  } else {
    content = props.children;
  }
  return (
    <div
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      onWheelCapture={props.onUserInteraction}
      onPointerDownCapture={props.onUserInteraction}
      onKeyDownCapture={props.onUserInteraction}
    >
      {content}
    </div>
  );
}
