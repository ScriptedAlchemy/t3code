import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import {
  WorkspaceOpenResult,
  WorkspaceTurnAnswer,
  WorkspaceResourceText,
  WORKSPACE_IMAGE_PART_BYTES,
  type WorkspacePanelMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  workspaceAttachAdmission,
  workspaceImageAdmission,
  workspaceObservationAttachment,
  type WorkspaceImageMimeType,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { WorkspaceActivityRead } from "@t3tools/client-runtime/pluginRuntime/workspacePanelActivity";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import {
  createActivityController,
  PluginHostProvider,
  WorkspacePanelSurface,
  workspaceResourceKey,
  type ActivitySnapshot,
  type WorkspacePanelProps,
  type WorkspaceResource,
  type WorkspaceSourceResult,
  type WorkspaceResourceViewProps,
} from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { createContext, use, useEffect, useState, type ReactNode } from "react";

import {
  WorkspaceHostContext,
  type WorkspaceHost,
} from "../components/plugins/workspaceHostContext";
import { createWorkspaceObservationOwner } from "../components/plugins/workspaceObservations";
import {
  useWorkspaceLabels,
  WorkspaceActionButton,
} from "../components/plugins/workspacePanelParts";
import {
  CommandSnapshot,
  ResourceNotice,
  WorkspaceDiffContent,
  WorkspaceFrameView,
  WorkspaceResourceFrame,
  WorkspaceSourceSnapshot,
} from "../components/plugins/WorkspaceResourceView";
import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";
import { type FrameResource, relayedFrameSource } from "./relayedFrames";

type Bridge = Pick<PluginRuntimeClient, "request" | "onActivity">;

const decodeOpen = Schema.decodeUnknownOption(WorkspaceOpenResult);
const decodeTurn = Schema.decodeUnknownOption(WorkspaceTurnAnswer);
const decodeText = Schema.decodeUnknownOption(WorkspaceResourceText);
const decodeActivity = Schema.decodeUnknownOption(WorkspaceActivityRead);

/** The kinds the native client opens in its own screens; the rest stay in the panel's viewer. */
const opensNatively = new Set<WorkspaceResource["kind"]>(["thread", "pull-request", "url", "file"]);

const base64Of = (bytes: Uint8Array) => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
};

let transfers = 0;

const isStale = (answer: unknown) =>
  typeof answer === "object" &&
  answer !== null &&
  "reason" in answer &&
  answer.reason === "stale-observation";

/**
 * Sends a captured image in order, in parts that each fit one bridge message, up to desktop's image
 * limit. The host checks the first part before keeping any bytes and attaches on the last.
 */
async function sendImageParts(
  bridge: Pick<PluginRuntimeClient, "request">,
  observation: {
    readonly id: string;
    readonly resource: WorkspaceResource;
    readonly label: string;
  },
  blob: Blob,
  capturedAt: string,
): Promise<unknown> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const transferId = `${observation.id}:${++transfers}`;
  let answer: unknown = null;
  for (let offset = 0; offset < bytes.length; offset += WORKSPACE_IMAGE_PART_BYTES) {
    answer = await bridge.request("workspace.imagePart", {
      transferId,
      offset,
      base64: base64Of(bytes.subarray(offset, offset + WORKSPACE_IMAGE_PART_BYTES)),
      ...(offset === 0
        ? {
            header: {
              observation,
              mimeType: blob.type as WorkspaceImageMimeType,
              totalBytes: bytes.length,
              capturedAt,
            },
          }
        : {}),
    });
    // Anything but "more" before the last part ends the transfer.
    const more =
      typeof answer === "object" &&
      answer !== null &&
      "status" in answer &&
      answer.status === "more";
    if (!more && offset + WORKSPACE_IMAGE_PART_BYTES < bytes.length) return answer;
  }
  return answer;
}

/** Threads whose resources the panel may name, from the latest activity the host sent. */
function sourceThreads(snapshot: ActivitySnapshot) {
  const threads = new Set(snapshot.scope.threadId === "" ? [] : [snapshot.scope.threadId]);
  for (const actor of snapshot.actors) {
    if (actor.environmentId === snapshot.scope.environmentId) threads.add(actor.sourceThreadId);
  }
  return threads;
}

/**
 * A plugin's workspace panel in the runtime page, with the props web's panel gets. The native client
 * pushes the project's activity and opens resources in its own screens; the plugin's own state, such
 * as Follow's paused selection, lives here and outlasts a reconnect.
 */
export function WorkspacePanelRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: WorkspacePanelMount;
  readonly registry: ComposerUiRegistry;
  readonly fallback: ReactNode;
}) {
  const { bridge, mount } = props;
  const gt = useGT();
  const labels = useWorkspaceLabels();
  const [owner] = useState(() => createActivityController(mount.activity));
  const [snapshot, setSnapshot] = useState(mount.activity);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client sends the project's activity as its work changes
  useEffect(
    () =>
      bridge.onActivity((next) => {
        if (owner.publish(next)) setSnapshot(next);
      }),
    [bridge, owner],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving the panel ends its activity, as web's owner does
  useEffect(() => () => owner.dispose(), [owner]);
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  const [captures] = useState(() => createWorkspaceObservationOwner(mount.scope));
  // The plugin hears "completed" at once, as on web; if the native client then refuses or fails,
  // the page says so instead of leaving the plugin's success standing unnoticed.
  const [attachProblem, setAttachProblem] = useState<string | null>(null);
  const reportAttach = (answer: unknown) => {
    if (typeof answer === "object" && answer !== null && "status" in answer) {
      if (answer.status === "completed") return;
      const reason = "reason" in answer ? answer.reason : null;
      setAttachProblem(
        reason === "stale-observation"
          ? gt`It changed before it could be added. Capture it again.`
          : reason === "permission-denied"
            ? gt`This connection can't add context to the draft.`
            : gt`Try again.`,
      );
      return;
    }
    setAttachProblem(gt`Try again.`);
  };
  const [connection] = useState(() => ({}));
  const threads = sourceThreads(snapshot);
  const resourceAllowed = (resource: WorkspaceResource) =>
    resource.environmentId === mount.scope.environmentId && threads.has(resource.threadId);
  const host: WorkspaceHost = {
    scope: mount.scope,
    connection,
    // The native client attaches captured context to the panel's thread composer when it can.
    canCapture: mount.attach !== null,
    canReadFiles: mount.canReadFiles,
    // The native client relays preview and device frames; the page never opens a stream itself.
    canReadScreens: mount.screens === true,
    captures,
    resourceAllowed,
  };
  const canOpenResource = (resource: WorkspaceResource) =>
    resourceAllowed(resource) &&
    opensNatively.has(resource.kind) &&
    (resource.kind !== "file" || mount.canReadFiles);
  const panelProps: WorkspacePanelProps = {
    scope: mount.scope,
    activity: owner.controller,
    parts: { ResourceView: RuntimeResourceView, ActionButton: WorkspaceActionButton },
    actions: {
      // Answered at once, as web's panel answers: the page checks what the host checks, then the
      // native client writes the file into the draft and alerts if that write fails, as its own
      // paste does.
      attachObservation: (observation) => {
        const capture = captures.resolve(observation, {
          scope: mount.scope,
          connection,
          canAttach: mount.attach !== null,
          resourceAllowed,
        });
        if ("status" in capture) return capture;
        if (capture.image) {
          const { blob, capturedAt, frameRef } = capture.image;
          const denied = workspaceImageAdmission(
            mount,
            { sourceThreadIds: [...threads], attach: mount.attach },
            { resource: capture.observation.resource, mimeType: blob.type, bytes: blob.size },
          );
          if (denied) return denied;
          const observation = {
            id: capture.observation.id,
            resource: capture.observation.resource,
            label: capture.observation.label.slice(0, 256),
          };
          // The exact frame these pixels came from attaches by the host's reference; a capture the
          // host never relayed, or one it no longer holds, sends its own bytes.
          void (
            frameRef
              ? bridge
                  .request("workspace.attachObservation", {
                    observation: {
                      ...observation,
                      text: "",
                      truncated: false,
                      image: { frameId: frameRef },
                    },
                  })
                  .then((answer) =>
                    isStale(answer)
                      ? sendImageParts(bridge, observation, blob, capturedAt)
                      : answer,
                  )
              : sendImageParts(bridge, observation, blob, capturedAt)
          )
            .then(reportAttach)
            .catch(() => reportAttach({ status: "failed" }));
          return { status: "completed" };
        }
        const context = {
          id: capture.observation.id,
          resource: capture.observation.resource,
          label: capture.observation.label.slice(0, 256),
          text: capture.text,
          truncated: capture.truncated,
        };
        const denied = workspaceAttachAdmission(
          mount,
          { sourceThreadIds: [...threads], canReadFiles: mount.canReadFiles, attach: mount.attach },
          {
            resource: context.resource,
            body: workspaceObservationAttachment({ ...context, suffix: "" }).body,
          },
        );
        if (denied) return denied;
        void bridge
          .request("workspace.attachObservation", { observation: context })
          .then(reportAttach)
          .catch(() => reportAttach({ status: "failed" }));
        return { status: "completed" };
      },
      openSource: (location) =>
        bridge.request("workspace.openSource", { location }).then((answer) => {
          const result = decodeOpen(answer);
          return (
            result._tag === "Some" ? result.value : { status: "failed" }
          ) as WorkspaceSourceResult;
        }),
      ...(mount.turns === true && {
        startTurn: ({ text }: { readonly text: string }) =>
          bridge.request("workspace.startTurn", { text }).then((answer) => {
            const result = decodeTurn(answer);
            return result._tag === "Some" ? result.value : { status: "failed" as const };
          }),
      }),
      canOpenResource,
      openResource: (resource) => {
        if (!canOpenResource(resource)) return { status: "refused", reason: "unavailable" };
        return {
          status: "pending",
          result: bridge.request("workspace.openResource", { resource }).then((answer) => {
            const result = decodeOpen(answer);
            return result._tag === "Some" ? result.value : { status: "failed" as const };
          }),
        };
      },
    },
    labels,
  };
  return (
    <WorkspaceHostContext value={host}>
      <RuntimeBridgeContext value={bridge}>
        <FeatureClientProvider client={client}>
          <div className="flex min-h-dvh min-w-0 flex-col bg-background">
            {attachProblem ? (
              <div
                role="alert"
                className="flex items-start gap-2 border-b bg-destructive/8 px-3 py-2 text-sm"
              >
                <p className="min-w-0 flex-1">
                  <T>Couldn't add this to the draft.</T> {attachProblem}
                </p>
                <WorkspaceActionButton onClick={() => setAttachProblem(null)}>
                  <T>Dismiss</T>
                </WorkspaceActionButton>
              </div>
            ) : null}
            <WorkspacePanelSurface
              registry={props.registry}
              contributionId={mount.contributionId}
              panelProps={panelProps}
              fallback={props.fallback}
            />
          </div>
        </FeatureClientProvider>
      </RuntimeBridgeContext>
    </WorkspaceHostContext>
  );
}

const RuntimeBridgeContext = createContext<Pick<PluginRuntimeClient, "request"> | null>(null);

/** Web's resource frame and source viewer, over text the native client read for the page. */
function RuntimeResourceView(props: WorkspaceResourceViewProps) {
  return (
    // A viewer can draw other plugins' file views, which must not see this panel's scope.
    <PluginHostProvider surface={null}>
      <WorkspaceResourceFrame {...props}>
        {props.resource.kind === "preview" || props.resource.kind === "device" ? (
          <RelayedFrames
            key={workspaceResourceKey(props.resource)}
            {...props}
            resource={props.resource}
          />
        ) : (
          <RuntimeResource key={workspaceResourceKey(props.resource)} {...props} />
        )}
      </WorkspaceResourceFrame>
    </PluginHostProvider>
  );
}

type Read =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | { readonly status: "too-large" }
  | {
      readonly status: "read";
      readonly name: string;
      readonly text: string;
      readonly truncated: boolean;
    }
  | { readonly status: "change"; readonly change: WorkspaceActivityRead & { kind: "diff" } }
  | { readonly status: "command"; readonly text: string; readonly truncated: boolean };

/** The kinds whose content the native client reads for the page's viewer. */
const readsContent = new Set<WorkspaceResource["kind"]>(["file", "diff", "command"]);

function readOf(answer: unknown): Read | null {
  const text = decodeText(answer);
  if (text._tag === "Some") return { status: "read", ...text.value };
  const activity = decodeActivity(answer);
  if (activity._tag === "Some") {
    const read = activity.value;
    return read.kind === "diff"
      ? { status: "change", change: read }
      : {
          status: "command",
          text: `${read.input}\n\n${read.output}`,
          truncated: read.truncated,
        };
  }
  return isTooLarge(answer) ? { status: "too-large" } : null;
}

const isTooLarge = (answer: unknown) =>
  typeof answer === "object" && answer !== null && "code" in answer && answer.code === "too-large";

function RuntimeResource(props: WorkspaceResourceViewProps) {
  const gt = useGT();
  const bridge = use(RuntimeBridgeContext);
  const { resource } = props;
  const [read, setRead] = useState<Read>(
    readsContent.has(resource.kind) && bridge ? { status: "loading" } : { status: "unavailable" },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the resource through the native client; the viewer holds it while paused
  useEffect(() => {
    if (!readsContent.has(resource.kind) || !bridge) return;
    const controller = new AbortController();
    void bridge
      .request("workspace.readResource", { resource }, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        const next = readOf(answer);
        setRead(
          (current) => next ?? (current.status === "loading" ? { status: "unavailable" } : current),
        );
      });
    return () => controller.abort();
  }, [bridge, resource]);
  if (read.status === "loading")
    return (
      <ResourceNotice>
        {resource.kind === "file" ? gt`Loading file…` : <T>Loading activity…</T>}
      </ResourceNotice>
    );
  if (read.status === "too-large")
    return (
      <ResourceNotice>
        <T>This recorded change is too large to show here.</T>
      </ResourceNotice>
    );
  if (read.status === "change")
    return (
      // Web's own change renderer, over the fields of the item the native client read.
      <WorkspaceDiffContent
        {...props}
        cwd={undefined}
        pending={false}
        item={{ ...read.change.change, type: "file_change" } as OrchestrationV2TurnItem}
      />
    );
  if (read.status === "command")
    return (
      <CommandSnapshot
        {...props}
        label={gt`Command output`}
        text={read.text}
        truncated={read.truncated}
        notice={<T>Command output unavailable</T>}
      />
    );
  if (read.status === "unavailable")
    return (
      <ResourceNotice>
        {resource.kind === "diff" ? (
          <T>This recorded change is unavailable.</T>
        ) : resource.kind === "command" ? (
          <T>Command output unavailable</T>
        ) : (
          <T>Open this activity to see it on this device.</T>
        )}
      </ResourceNotice>
    );
  return (
    <WorkspaceSourceSnapshot
      {...props}
      name={read.name}
      label={gt`Workspace file snapshot: ${{ path: read.name }}`}
      snapshot={{ text: read.text, truncated: read.truncated }}
    />
  );
}

function RelayedFrames(props: WorkspaceResourceViewProps & { readonly resource: FrameResource }) {
  const gt = useGT();
  const bridge = use(RuntimeBridgeContext);
  const { resource } = props;
  if (!bridge)
    return (
      <ResourceNotice>
        <T>This screen is unavailable. Open its existing session to continue.</T>
      </ResourceNotice>
    );
  return (
    <WorkspaceFrameView
      {...props}
      label={
        resource.kind === "device"
          ? gt`Device frame: ${{ name: resource.name }}`
          : gt`Browser frame: ${{ url: resource.tabId }}`
      }
      sourceKey={workspaceResourceKey(resource)}
      source={relayedFrameSource(bridge, resource)}
    />
  );
}
