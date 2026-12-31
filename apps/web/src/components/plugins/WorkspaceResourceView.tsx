import { VirtualizedFile } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import {
  createDeviceStreamClient,
  type DeviceScreenSize,
} from "@t3tools/client-runtime/device/stream";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createPreviewFramePainter,
  createPreviewStreamClient,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { DeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/shell";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { DevicePlatform } from "@t3tools/contracts/device";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import { previewPdfAssetUrl } from "@t3tools/shared/preview";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import {
  PluginHostProvider,
  workspaceResourceKey,
  type WorkspaceResource,
  type WorkspaceResourceViewProps,
} from "@t3tools/plugin-api/ui";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toolCallDiff } from "~/lib/toolCallDiff";
import { randomUUID } from "~/lib/utils";
import { useThreadPreviewState } from "~/previewStateStore";
import { refreshDeviceHubAccess, useDeviceHubAccess, useDeviceState } from "~/state/device";
import { useProject, useQuietThreadProjection, useThreadStatus } from "~/state/entities";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { orchestrationEnvironment } from "~/state/orchestration";
import { refreshPreviewStreamAccess, usePreviewStreamAccess } from "~/state/previewStream";
import { useEnvironmentQuery } from "~/state/query";
import { useTurnItemDetail } from "~/state/queries";
import { useCommandOutputStreaming } from "../chat/CommandOutputPanel";
import ReadOnlySourcePreview, {
  type ReadOnlySourceQuoteSelection,
} from "../files/ReadOnlySourcePreview";
import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { usePreviewSession } from "../preview/usePreviewSession";
import { WorkspaceSourceView } from "./WorkspaceSourceActions";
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
  const live = props.live === true;
  const isCurrentMode = useStableCallback((mode: boolean) => (props.live === true) === mode);
  const truncated = snapshot?.truncated ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes the observation when the rendered source, selection or follow mode changes
  useLayoutEffect(() => {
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
      isCurrent: () => isCurrentMode(live),
    });
    notify(capture?.observation ?? null);
    return () => {
      if (capture) captures.revoke(capture.observation.id);
      notify(null);
    };
  }, [
    captures,
    canCapture,
    connection,
    resource,
    label,
    text,
    truncated,
    selectionText,
    live,
    isCurrentMode,
    notify,
  ]);
}

function quotedLines(text: string, selection: ReadOnlySourceQuoteSelection): string {
  return text
    .split("\n")
    .slice(selection.startLine - 1, selection.endLine)
    .join("\n");
}

type SavedSource = Parameters<typeof WorkspaceSourceView>[0]["source"];

function WorkspaceSnapshotPreview({
  source,
  ...preview
}: Parameters<typeof ReadOnlySourcePreview>[0] & { readonly source: SavedSource }) {
  return (
    <WorkspaceSourceView source={source} surface="file.preview">
      <ReadOnlySourcePreview {...preview} />
    </WorkspaceSourceView>
  );
}

export function WorkspaceSourceSnapshot(
  props: WorkspaceResourceViewProps & {
    readonly name: string;
    readonly label: string;
    readonly snapshot: TextSnapshot;
    readonly source?: SavedSource;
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
  const line = props.resource.kind === "file" ? props.resource.line : undefined;
  const revealLine: FileOptions<unknown, undefined>["onPostRender"] = (_, instance, phase) => {
    if (
      phase !== "mount" ||
      line === undefined ||
      line <= 0 ||
      !Number.isInteger(line) ||
      !(instance instanceof VirtualizedFile)
    )
      return;
    instance.scrollToLine(line, "center", () => undefined);
  };
  const [selection, setSelection] = useState<{
    source: string;
    text: string;
    kind: "selection" | "quote";
  } | null>(null);
  if (selection && selection.source !== snapshot.text) setSelection(null);
  useObservation(
    props,
    props.label,
    snapshot,
    selection?.source === snapshot.text ? selection.text : null,
  );
  const onSelectionChange = useStableCallback((text: string | null) => {
    setSelection((current) => {
      if (text === null) return current?.kind === "quote" ? current : null;
      return current?.source === snapshot.text && current.text === text
        ? current
        : { source: snapshot.text, text, kind: "selection" };
    });
  });
  const onQuoteSelection = (quote: ReadOnlySourceQuoteSelection) => {
    const text = quotedLines(quote.contents, quote);
    setSelection({ source: quote.contents, text, kind: "quote" });
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b px-3 py-2 text-xs text-muted-foreground">{props.label}</div>
      {snapshot.truncated ? (
        <p className="px-3 py-1 text-xs text-muted-foreground">
          <T>Only part of this content is available.</T>
        </p>
      ) : null}
      <WorkspaceSnapshotPreview
        source={props.source ?? null}
        name={props.name}
        text={snapshot.text}
        onPostRender={revealLine}
        onSelectionChange={onSelectionChange}
        onQuoteSelection={onQuoteSelection}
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

function WorkspaceFileContent({
  query,
  ...props
}: WorkspaceResourceViewProps & {
  readonly resource: Extract<WorkspaceResource, { kind: "file" }>;
  readonly cwd: string;
  readonly projectId: ProjectId;
  readonly query: ReturnType<typeof useProjectFileQuery>;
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
  const savedFile = query.savedData;
  const source =
    savedFile?.contents === held.text && savedFile.truncated === held.truncated
      ? {
          threadRef: scopeThreadRef(
            props.resource.environmentId as EnvironmentId,
            props.resource.threadId as ThreadId,
          ),
          projectId: props.projectId,
          cwd: props.cwd,
          savedFile,
          revealLine: props.resource.line ?? null,
        }
      : null;
  return (
    <>
      {props.live === true && !query.isPending && (!query.isFile || query.error) ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          <T>Couldn't refresh this file. Showing the last loaded snapshot.</T>
        </p>
      ) : null}
      <WorkspaceSourceSnapshot
        {...props}
        source={source}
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

function workspaceDiffTarget(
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
  return (
    <CommandSnapshot
      {...props}
      text={next}
      truncated={false}
      notice={detail.isPending ? <T>Loading output…</T> : <T>Command output unavailable</T>}
    />
  );
}

/** Reads the same subscription as the timeline's command panel, but holds its text while paused. */
function StreamingCommandResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "command" }>;
    readonly item: Extract<ThreadStructureTurnItem, { type: "command_execution" }>;
    readonly label: string;
  },
) {
  const { data, error } = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandOutput({
      environmentId: props.resource.environmentId as EnvironmentId,
      input: {
        threadId: props.resource.threadId as ThreadId,
        itemId: props.resource.itemId as TurnItemId,
      },
    }),
  );
  return (
    <CommandSnapshot
      {...props}
      text={data ? `${props.item.input}\n\n${terminalOutputPlainText(data.output.text)}` : null}
      truncated={data?.output.truncated ?? false}
      notice={error === null ? <T>Loading output…</T> : <T>Command output unavailable</T>}
    />
  );
}

export function CommandSnapshot(
  props: WorkspaceResourceViewProps & {
    readonly label: string;
    readonly text: string | null;
    readonly truncated: boolean;
    readonly notice: ReactNode;
  },
) {
  const next = props.text === null ? null : { text: props.text, truncated: props.truncated };
  const [held, setHeld] = useState(next);
  if (
    next !== null &&
    (props.live === true || held === null) &&
    (held?.text !== next.text || held.truncated !== next.truncated)
  )
    setHeld(next);
  if (held === null) return <ResourceNotice>{props.notice}</ResourceNotice>;
  return (
    <WorkspaceSourceSnapshot
      {...props}
      name="command-output.txt"
      label={props.label}
      snapshot={held}
    />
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
    (session !== last.session && (!session || !last.session || props.live === true))
  )
    setLast({ epoch: serverEpoch, session });
  const known = session && (last.epoch === serverEpoch ? (last.session ?? session) : session);

  const url = known && known.navStatus._tag !== "Idle" ? known.navStatus.url : props.resource.tabId;
  const pdf = known?.navStatus._tag === "Success" && previewPdfAssetUrl(url, httpBaseUrl) !== null;
  if (known?.runtime === "server" && !pdf)
    return (
      <StreamView {...props} label={gt`Browser frame: ${{ url }}`} serverEpoch={serverEpoch} />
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

const MAX_FRAME_EDGE = 1280;
const MJPEG_FRAME_INTERVAL_MS = 250;
const MAX_ACCESS_REFRESHES = 3;

type WorkspaceFrameStatus = "connecting" | "live" | "disconnected" | "unavailable";

interface WorkspaceFrameEvents {
  /**
   * The source painted a frame. A source that relays frames the host holds names it, so a capture
   * of exactly this frame can be attached by that name instead of its pixels.
   */
  readonly onFrame: (frameRef?: string) => void;
  readonly onStatus: (status: WorkspaceFrameStatus) => void;
  /** The transport refused its access; the view decides whether `refresh` may run again. */
  readonly onUnauthorized: (refresh: () => void) => void;
}

/** Starts painting frames into `canvas` and returns the function that stops all frame work. */
export type WorkspaceFrameSource = (
  canvas: HTMLCanvasElement,
  events: WorkspaceFrameEvents,
) => () => void;

const connectingFrameSource: WorkspaceFrameSource = (_canvas, events) => {
  events.onStatus("connecting");
  return () => undefined;
};

function browserFrameSource(input: {
  readonly access: DeviceHubAccess;
  readonly threadId: string;
  readonly tabId: string;
  readonly refreshAccess: () => void;
}): WorkspaceFrameSource {
  return (canvas, events) => {
    const painter = createPreviewFramePainter(canvas, events.onFrame);
    const unavailable = () => events.onStatus("unavailable");
    const client = createPreviewStreamClient(
      {
        access: input.access,
        threadId: input.threadId,
        tabId: input.tabId,
        maxWidth: MAX_FRAME_EDGE,
        maxHeight: MAX_FRAME_EDGE,
        interactive: false,
      },
      {
        onFrame: painter.paint,
        onViewport: () => undefined,
        onConnectedChange: (connected) =>
          events.onStatus(connected ? "connecting" : "disconnected"),
        onUnauthorized: () => events.onUnauthorized(input.refreshAccess),
        onGone: unavailable,
        onHostSetup: unavailable,
        onUnavailable: unavailable,
      },
    );
    return () => {
      painter.stop();
      client.stop();
    };
  };
}

function deviceFrameRotation(platform: DevicePlatform, screen: DeviceScreenSize | null): number {
  if (platform !== "ios" || !screen || screen.width > screen.height) return 0;
  switch (screen.orientation) {
    case "landscape_left":
      return 90;
    case "landscape_right":
      return -90;
    case "portrait_upside_down":
      return 180;
    default:
      return 0;
  }
}

function deviceFrameSource(input: {
  readonly access: DeviceHubAccess;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly serveSimOnly: boolean;
  readonly refreshAccess: () => void;
  readonly resolve: Parameters<typeof createDeviceStreamClient>[3];
}): WorkspaceFrameSource {
  return (canvas, events) => {
    const context = canvas.getContext("2d");
    let stopped = false;
    let screen: DeviceScreenSize | null = null;
    let mjpeg: HTMLImageElement | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Frames are drawn upright and capped, so the canvas is also the attachable image.
    const present = (source: CanvasImageSource, width: number, height: number) => {
      if (stopped || !context || width <= 0 || height <= 0) return false;
      const rotation = deviceFrameRotation(input.platform, screen);
      const scale = Math.min(1, MAX_FRAME_EDGE / width, MAX_FRAME_EDGE / height);
      const scaledWidth = Math.max(1, Math.round(width * scale));
      const scaledHeight = Math.max(1, Math.round(height * scale));
      const sideways = rotation === 90 || rotation === -90;
      const outputWidth = sideways ? scaledHeight : scaledWidth;
      const outputHeight = sideways ? scaledWidth : scaledHeight;
      if (canvas.width !== outputWidth || canvas.height !== outputHeight) {
        canvas.width = outputWidth;
        canvas.height = outputHeight;
      }
      context.save();
      context.translate(outputWidth / 2, outputHeight / 2);
      context.rotate((rotation * Math.PI) / 180);
      context.drawImage(source, -scaledWidth / 2, -scaledHeight / 2, scaledWidth, scaledHeight);
      context.restore();
      events.onFrame();
      return true;
    };
    const sampleMjpeg = () => {
      timer = null;
      if (stopped || !mjpeg) return;
      if (mjpeg.naturalWidth > 0 && mjpeg.naturalHeight > 0)
        present(mjpeg, mjpeg.naturalWidth, mjpeg.naturalHeight);
      if (!stopped && mjpeg) timer = setTimeout(sampleMjpeg, MJPEG_FRAME_INTERVAL_MS);
    };
    const client = createDeviceStreamClient(
      {
        access: input.access,
        platform: input.platform,
        deviceId: input.deviceId,
        serveSimOnly: input.serveSimOnly,
        videoOnly: true,
      },
      { present },
      {
        onScreen: (next) => {
          screen = next;
        },
        onStatus: (status) => events.onStatus(status === "error" ? "unavailable" : "connecting"),
        onUnauthorized: () => events.onUnauthorized(input.refreshAccess),
        onMjpegFallback: () => {
          if (stopped) return;
          const image = new Image();
          image.crossOrigin = input.access.credentials ? "use-credentials" : "anonymous";
          mjpeg = image;
          client.setMjpegImage(image);
          if (timer !== null) clearTimeout(timer);
          sampleMjpeg();
        },
        onCanvasVideo: () => {
          mjpeg = null;
          if (timer !== null) clearTimeout(timer);
          timer = null;
        },
        onInputConnected: () => undefined,
      },
      input.resolve,
    );
    client.start();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      mjpeg = null;
      client.stop();
    };
  };
}

/** Whether the element has a box inside its window's viewport and that document is shown. */
function useRenderedVisibility(element: HTMLElement | null): boolean {
  const [visibility, setVisibility] = useState({ intersecting: false, documentVisible: true });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the element's intersection and its own document's visibility, which only the browser reports
  useEffect(() => {
    if (!element) return;
    // A thread pop-out is another document with its own viewport and visibility.
    const doc = element.ownerDocument;
    const view = doc.defaultView ?? window;
    let intersecting = false;
    const publish = () => {
      const documentVisible = doc.visibilityState !== "hidden";
      setVisibility((current) =>
        current.intersecting === intersecting && current.documentVisible === documentVisible
          ? current
          : { intersecting, documentVisible },
      );
    };
    const observer = new view.IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      if (entry) intersecting = entry.isIntersecting;
      publish();
    });
    observer.observe(element);
    doc.addEventListener("visibilitychange", publish);
    publish();
    return () => {
      observer.disconnect();
      doc.removeEventListener("visibilitychange", publish);
    };
  }, [element]);
  return element !== null && visibility.intersecting && visibility.documentVisible;
}

/**
 * Encodes what the canvas shows now. `toBlob` copies the bitmap when called, so the frame name read
 * in the same step names exactly the pixels encoded, even if a later frame paints before it resolves.
 */
function encodeFrame(
  canvas: HTMLCanvasElement,
  painted: { readonly ref: string | null },
): Promise<{ readonly blob: Blob; readonly frameRef: string | null } | null> {
  return new Promise((resolve) => {
    const frameRef = painted.ref;
    try {
      canvas.toBlob((blob) => resolve(blob ? { blob, frameRef } : null), "image/png");
    } catch {
      // A frame drawn from an opaque cross-origin image can be shown but not read back.
      resolve(null);
    }
  });
}

/**
 * Paints a preview or device screen. Frame work runs only while the screen can be read, the view
 * is on screen in a shown document, and the viewer is live or has no frame yet; a paused viewer
 * keeps its last frame and offers it as an image observation.
 */
export function WorkspaceFrameView(
  props: WorkspaceResourceViewProps & {
    readonly label: string;
    readonly source: WorkspaceFrameSource;
    readonly sourceKey: string;
  },
) {
  const host = useWorkspaceHost();
  const { captures, connection, canCapture, canReadScreens } = host;
  const [canvas] = useState(() => {
    const element = document.createElement("canvas");
    element.className = "size-full object-contain";
    return element;
  });
  const [mount, setMount] = useState<HTMLDivElement | null>(null);
  const visible = useRenderedVisibility(mount);
  const [status, setStatus] = useState<WorkspaceFrameStatus>("connecting");
  const [frame, setFrame] = useState<{ label: string; capturedAt: string } | null>(null);
  const [capture, setCapture] = useState<{
    frame: NonNullable<typeof frame>;
    failed: boolean;
  } | null>(null);
  const [resource] = useState(props.resource);
  const [refreshes] = useState({ count: 0 });
  // The name of the frame the canvas shows, set whenever a frame paints, even one that lands after
  // the transport stopped, so the canvas and its name never disagree.
  const [painted] = useState<{ ref: string | null }>({ ref: null });
  const live = props.live === true;
  const running = canReadScreens && visible && (live || frame === null);
  // A source is rebuilt every render; only a new source key means a different transport.
  const [selected, setSelected] = useState({ key: props.sourceKey, source: props.source });
  if (selected.key !== props.sourceKey) setSelected({ key: props.sourceKey, source: props.source });
  const source = selected.source;
  const notify = useStableCallback(
    (observation: Parameters<NonNullable<typeof props.onObservationChange>>[0]) => {
      props.onObservationChange?.(observation);
    },
  );
  const recordFrame = useStableCallback(() =>
    setFrame({ label: props.label, capturedAt: new Date().toISOString() }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the previous transport before the canvas can paint after pause
  useLayoutEffect(() => {
    if (!running) return;
    let active = true;
    const stop = source(canvas, {
      onFrame: (frameRef) => {
        painted.ref = frameRef ?? null;
        if (!active) return;
        refreshes.count = 0;
        setStatus("live");
        recordFrame();
      },
      onStatus: (next) => {
        if (active) setStatus(next);
      },
      onUnauthorized: (refresh) => {
        if (!active) return;
        if (refreshes.count >= MAX_ACCESS_REFRESHES) {
          setStatus("unavailable");
          return;
        }
        refreshes.count += 1;
        setStatus("disconnected");
        refresh();
      },
    });
    return () => {
      active = false;
      stop();
    };
  }, [running, canvas, source, refreshes, recordFrame, painted]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- encodes the held frame into the host capture owner and revokes it when the frame, permission or connection changes
  useLayoutEffect(() => {
    if (live || running || frame === null || !connection || !canCapture || !canReadScreens) {
      notify(null);
      return;
    }
    let current = true;
    let captured: ReturnType<typeof captures.capture> = null;
    void encodeFrame(canvas, painted).then((encoded) => {
      if (!current) return;
      captured = encoded
        ? captures.capture({
            id: randomUUID(),
            resource,
            label: frame.label,
            text: "",
            image: {
              blob: encoded.blob,
              capturedAt: frame.capturedAt,
              ...(encoded.frameRef === null ? {} : { frameRef: encoded.frameRef }),
            },
            connection,
            isCurrent: () => current,
          })
        : null;
      setCapture({ frame, failed: captured === null });
      notify(captured?.observation ?? null);
    });
    return () => {
      current = false;
      if (captured) captures.revoke(captured.observation.id);
      notify(null);
    };
  }, [
    live,
    running,
    frame,
    connection,
    canCapture,
    canReadScreens,
    captures,
    canvas,
    painted,
    resource,
    notify,
  ]);
  const attachCanvas = (element: HTMLDivElement | null) => {
    setMount(element);
    if (!element) return;
    element.append(canvas);
    return () => {
      canvas.remove();
      setMount(null);
    };
  };
  const held = frame !== null && !live;
  const label = held ? frame.label : props.label;
  const captureState = capture?.frame === frame ? capture : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b px-3 py-2 text-xs text-muted-foreground">{label}</div>
      <div className="px-3 py-2 text-xs text-muted-foreground" role="status">
        {status === "unavailable" ? (
          <T>This screen is unavailable. Open its existing session to continue.</T>
        ) : held ? (
          captureState === null ? (
            <T>Preparing this frame…</T>
          ) : captureState.failed ? (
            <T>This frame can be viewed but couldn't be attached.</T>
          ) : (
            <T>Paused frame</T>
          )
        ) : !visible ? (
          <T>Screen updates pause while this view is hidden.</T>
        ) : status === "disconnected" ? (
          <T>The screen disconnected. Showing its last available frame.</T>
        ) : frame !== null ? (
          <T>Live screen</T>
        ) : (
          <T>Loading screen…</T>
        )}
      </div>
      <div
        ref={attachCanvas}
        role="img"
        aria-label={label}
        className="min-h-0 flex-1 overflow-hidden bg-black"
      />
    </div>
  );
}

function BrowserStreamResource(
  props: WorkspaceResourceViewProps & {
    readonly resource: Extract<WorkspaceResource, { kind: "preview" }>;
    readonly label: string;
    readonly serverEpoch: string | null;
  },
) {
  const environmentId = props.resource.environmentId as EnvironmentId;
  const access = usePreviewStreamAccess(environmentId, { retry: props.live === true });
  return (
    <WorkspaceFrameView
      key={props.serverEpoch}
      {...props}
      sourceKey={JSON.stringify(access)}
      source={
        access
          ? browserFrameSource({
              access,
              threadId: props.resource.threadId,
              tabId: props.resource.tabId,
              refreshAccess: () => refreshPreviewStreamAccess(environmentId),
            })
          : connectingFrameSource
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
  if (session)
    return (
      <WorkspaceFrameView
        key={session.openedAt}
        {...props}
        label={gt`Device frame: ${{ name: props.resource.name }}`}
        sourceKey={JSON.stringify([access, host?.kind])}
        source={
          access
            ? deviceFrameSource({
                resolve,
                access,
                platform: session.platform,
                deviceId: session.deviceId,
                serveSimOnly: host?.kind === "simlock",
                refreshAccess: () => refreshDeviceHubAccess(environmentId),
              })
            : connectingFrameSource
        }
      />
    );
  return (
    <ResourceNotice>
      <p>{props.resource.name}</p>
      <p>{!loaded ? <T>Loading screen…</T> : <T>This device session is no longer available.</T>}</p>
    </ResourceNotice>
  );
}

export function ResourceNotice(props: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3 overflow-auto p-4 text-sm text-muted-foreground">
      {props.children}
    </div>
  );
}

function ReferenceResource(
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
          key={JSON.stringify([projection.thread.projectId, cwd])}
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
    // A viewer can draw other plugins' file views, which must not see this panel's scope.
    <PluginHostProvider surface={null}>
      <WorkspaceResourceFrame {...props}>
        <ScopedResource key={workspaceResourceKey(props.resource)} {...props} />
      </WorkspaceResourceFrame>
    </PluginHostProvider>
  );
}

/**
 * Gates every resource on the host's current scope, connection and permissions. A refused
 * resource unmounts its viewer, which revokes the viewer's observation, so no content from an
 * earlier scope or connection stays on screen.
 */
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
  } else if (host.connection === null) {
    content = (
      <ResourceNotice>
        <T>This workspace is disconnected.</T>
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
