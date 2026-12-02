import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type { EnvironmentId, ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts";
import {
  workspaceResourceKey,
  type WorkspaceResource,
  type WorkspaceResourceViewProps,
} from "@t3tools/plugin-api/ui";
import { T, useGT } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toolCallDiff } from "~/lib/toolCallDiff";
import { randomUUID } from "~/lib/utils";
import { useThreadPreviewState } from "~/previewStateStore";
import { useDeviceState } from "~/state/device";
import { useProject, useQuietThreadProjection, useThreadStatus } from "~/state/entities";
import { useTurnItemDetail } from "~/state/queries";
import { CommandOutputPanel, useCommandOutputStreaming } from "../chat/CommandOutputPanel";
import ReadOnlySourcePreview from "../files/ReadOnlySourcePreview";
import { useProjectFileQuery } from "../files/projectFilesQueryState";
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
  },
) {
  const gt = useGT();
  const query = useProjectFileQuery(
    props.resource.environmentId as EnvironmentId,
    props.cwd,
    props.resource.path,
  );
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
        {query.isPending ? gt("Loading file…") : (query.error ?? gt("File unavailable"))}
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
        label={gt("Workspace file snapshot: {path}", { path: props.resource.path })}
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
  const label = gt("Command output");
  if (!streaming) {
    return <LegacyCommandResource {...props} label={label} />;
  }
  return <StreamingCommandResource {...props} label={label} />;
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

function BrowserResource(props: {
  readonly resource: Extract<WorkspaceResource, { kind: "preview" }>;
}) {
  const ref = scopeThreadRef(
    props.resource.environmentId as EnvironmentId,
    props.resource.threadId as ThreadId,
  );
  const state = useThreadPreviewState(ref);
  const session = state.sessions[props.resource.tabId];
  return (
    <ResourceNotice>
      {session ? (
        <>
          <p className="break-all">
            {session.navStatus._tag === "Idle" ? props.resource.tabId : session.navStatus.url}
          </p>
          <p>
            <T>Open this browser to view or control its existing session.</T>
          </p>
        </>
      ) : (
        <T>This browser session is no longer available.</T>
      )}
    </ResourceNotice>
  );
}

function DeviceResource(props: {
  readonly resource: Extract<WorkspaceResource, { kind: "device" }>;
}) {
  const { state } = useDeviceState(props.resource.environmentId as EnvironmentId);
  const session = state.sessions.find(
    (candidate) =>
      candidate.threadId === props.resource.threadId &&
      candidate.hostId === props.resource.hostId &&
      candidate.deviceId === props.resource.deviceId,
  );
  return (
    <ResourceNotice>
      <p>{props.resource.name}</p>
      <p>
        {session ? (
          <T>Open this device to view or control its existing session.</T>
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
  const gt = useGT();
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
        <FileResource {...props} resource={resource} cwd={cwd} />
      ) : (
        <ResourceNotice>
          <T>The source workspace is unavailable.</T>
        </ResourceNotice>
      );
    case "diff": {
      if (item?.type !== "file_change")
        return (
          <ResourceNotice>
            <T>This recorded change is unavailable.</T>
          </ResourceNotice>
        );
      const diff = toolCallDiff(item, cwd);
      const text =
        diff.patch ?? diff.content.map((part) => `${part.label}\n${part.text}`).join("\n\n");
      return (
        <WorkspaceSourceSnapshot
          {...props}
          name={`${item.fileName}.diff`}
          label={gt("Recorded change: {path}", { path: item.fileName })}
          snapshot={{ text, truncated: diff.truncated }}
        />
      );
    }
    case "command":
      return item?.type === "command_execution" ? (
        <CommandResource {...props} resource={resource} item={item} />
      ) : (
        <ResourceNotice>
          <T>Command output unavailable</T>
        </ResourceNotice>
      );
    case "preview":
      return <BrowserResource resource={resource} />;
    case "device":
      return <DeviceResource resource={resource} />;
    case "url":
      return (
        <ResourceNotice>
          <p className="break-all">{resource.url}</p>
          <p>
            <T>Open this link to explore the page.</T>
          </p>
        </ResourceNotice>
      );
    case "pull-request":
      return (
        <ResourceNotice>
          <p>
            {resource.repository} #{resource.number}
          </p>
          <p className="break-all">{resource.url}</p>
          <p>
            <T>Open this pull request to explore its review.</T>
          </p>
        </ResourceNotice>
      );
    case "thread":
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
  const host = useWorkspaceHost();
  if (!host.resourceAllowed(props.resource))
    return (
      <ResourceNotice>
        <T>This resource is outside the active workspace.</T>
      </ResourceNotice>
    );
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onWheelCapture={props.onUserInteraction}
      onPointerDownCapture={props.onUserInteraction}
      onKeyDownCapture={props.onUserInteraction}
    >
      <ScopedResource key={workspaceResourceKey(props.resource)} {...props} />
    </div>
  );
}
