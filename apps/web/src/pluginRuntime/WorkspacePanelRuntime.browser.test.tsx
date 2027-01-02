import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  workspacePanelHandlers,
  workspacePanelMount,
  type WorkspaceResourceDestination,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import type {
  ActivitySnapshot,
  WorkspaceObservation,
  WorkspacePanelProps,
} from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";
import { useState, useSyncExternalStore } from "react";

import { createWorkspacePanelMedia } from "@t3tools/client-runtime/pluginRuntime/workspacePanelMedia";

import { render } from "../../test/render";
import { useWorkspaceHost, WorkspaceHostContext } from "../components/plugins/workspaceHostContext";
import {
  WorkspaceFrameView,
  type WorkspaceFrameSource,
} from "../components/plugins/WorkspaceResourceView";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const DIGEST = "a".repeat(64);
const snapshot = (status: ActivitySnapshot["status"], paths: string[]): ActivitySnapshot => ({
  scope,
  status,
  sequence: paths.length,
  actors: [{ id: "a:t", label: "Thread", environmentId: "env", sourceThreadId: "t" }],
  entries: paths.map((path, index) => ({
    id: `e${index}`,
    itemId: `e${index}`,
    actorId: "a:t",
    runId: null,
    kind: "file_change",
    title: path,
    status: "completed",
    updatedAt: `2026-12-31T00:00:0${index}.000Z`,
    targets: [{ kind: "file", environmentId: "env", threadId: "t", path }],
  })),
  truncated: false,
});

/** Follow's shape: its paused selection is its own state; it shows and opens the latest target. */
function FollowLike({ activity, parts, actions, labels }: WorkspacePanelProps) {
  const current = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const [paused, setPaused] = useState<string | null>(null);
  const [observation, setObservation] = useState<WorkspaceObservation | null>(null);
  const [attachResult, setAttachResult] = useState("none");
  const [sourceResult, setSourceResult] = useState("none");
  const latest = current.entries.at(-1)?.targets[0] ?? null;
  const shown =
    paused === null ? latest : (current.entries.find((e) => e.id === paused)?.targets[0] ?? null);
  return (
    <div>
      <p>{`${current.status} ${paused === null ? labels.following : labels.paused}`}</p>
      <parts.ActionButton
        onClick={() => setPaused(paused === null ? (current.entries.at(-1)?.id ?? null) : null)}
      >
        {paused === null ? labels.pause : labels.resume}
      </parts.ActionButton>
      {shown ? (
        <>
          <parts.ActionButton
            onClick={() => {
              const result = actions.openResource(shown);
              if (result.status === "pending") void result.result;
            }}
          >
            {labels.open}
          </parts.ActionButton>
          <parts.ActionButton
            disabled={observation === null}
            onClick={() =>
              observation && setAttachResult(actions.attachObservation(observation).status)
            }
          >
            {labels.attach}
          </parts.ActionButton>
          <parts.ActionButton
            onClick={() =>
              void actions
                .openSource?.({
                  kind: "workspace",
                  environmentId: "env",
                  projectId: "p",
                  threadId: "t",
                  checkoutDigest: DIGEST,
                  path: "src/a.ts",
                  line: 1,
                  sha256: "b".repeat(64),
                })
                .then((result) => setSourceResult(result.status))
            }
          >
            Reveal source
          </parts.ActionButton>
          <p>{`attach ${attachResult} source ${sourceResult}`}</p>
          <parts.ResourceView
            resource={shown}
            live={paused === null}
            onObservationChange={setObservation}
          />
        </>
      ) : null}
    </div>
  );
}

const entry: RegisteredWorkspacePanel = {
  id: "t3/follow/pane",
  pluginId: "t3/follow",
  releaseId: "1",
  instanceId: 1,
  title: "Follow",
  followActiveThread: true,
  Component: FollowLike,
};
// A registry's snapshot keeps its identity until a registration changes.
const registrations = { diagnostics: [], workspacePanels: [entry] };
const registry = {
  getSnapshot: () => registrations,
  subscribe: () => () => {},
  reportRenderFailure: () => {},
} as unknown as ComposerUiRegistry;

describe("workspace panel in the runtime page", () => {
  it("keeps a paused panel paused across a reconnect, views bridged files and opens them natively", async () => {
    const mount = workspacePanelMount({
      contributionId: entry.id,
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: snapshot("live", ["src/a.ts"]),
      canReadFiles: true,
      attach: { maxBytes: 65_536 },
    })!;
    const opened: WorkspaceResourceDestination[] = [];
    const attached: Array<{ name: string; body: string }> = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({
            sourceThreadIds: ["t"],
            canReadFiles: true,
            attach: { maxBytes: 65_536 },
          }),
          open: (destination) => (opened.push(destination), true),
          attach: (file) => (attached.push(file), true),
          attachSuffix: { context: "Context", excerpt: "Excerpt" },
          readSource: async () => ({
            text: 'export const file = "src/a.ts";',
            checkoutDigest: DIGEST,
            sha256: "b".repeat(64),
          }),
          readFile: async (resource) => ({
            text: `export const file = "${resource.path}";`,
            truncated: false,
          }),
        }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    await expect.element(screen.getByText("live Following")).toBeVisible();
    await expect.element(screen.getByText('export const file = "src/a.ts";')).toBeVisible();

    await screen.getByRole("button", { name: "Pause" }).click();
    await expect.element(screen.getByText("live Paused")).toBeVisible();
    // The connection drops and returns with new work; the page is never remounted.
    host.cancelRequests();
    host.activity(snapshot("cached", ["src/a.ts"]));
    await expect.element(screen.getByText("cached Paused")).toBeVisible();
    host.activity(snapshot("live", ["src/a.ts", "src/b.ts"]));
    await expect.element(screen.getByText("live Paused")).toBeVisible();
    await expect.element(screen.getByText('export const file = "src/a.ts";')).toBeVisible();

    await screen.getByRole("button", { name: "Open" }).click();
    await expect
      .poll(() => opened)
      .toEqual([{ kind: "file", environmentId: "env", threadId: "t", path: "src/a.ts" }]);
    // The paused viewer's capture attaches to the native draft; the source opens natively.
    await screen.getByRole("button", { name: "Attach context" }).click();
    await expect.element(screen.getByText("attach completed source none")).toBeVisible();
    await expect.poll(() => attached.length).toBe(1);
    expect(attached[0]!.name.startsWith("file-Context-")).toBe(true);
    expect(attached[0]!.body).toBe(
      'Workspace file snapshot: src/a.ts\nenv / t\n\nexport const file = "src/a.ts";',
    );
    await screen.getByRole("button", { name: "Reveal source" }).click();
    await expect.element(screen.getByText("attach completed source completed")).toBeVisible();
    expect(opened.at(-1)).toEqual({
      kind: "file",
      environmentId: "env",
      threadId: "t",
      path: "src/a.ts",
      line: 1,
    });
    await screen.getByRole("button", { name: "Resume" }).click();
    await expect.element(screen.getByText('export const file = "src/b.ts";')).toBeVisible();
  });

  it("attaches exactly the captured frame by reference, never a later one, else its own bytes", async () => {
    const preview = { kind: "preview" as const, environmentId: "env", threadId: "t", tabId: "tab" };
    let time = 0;
    const media = createWorkspacePanelMedia({ now: () => time });
    const frameBytes = (fill: number) => new Uint8Array(200_000).fill(fill);
    // What a relaying source does: the host holds each frame and the source names it as it paints.
    const paints: Array<(canvas: HTMLCanvasElement) => void> = [];
    let named = true;
    const paint = (canvas: HTMLCanvasElement, onFrame: (ref?: string) => void, fill: number) => {
      canvas.width = 4;
      canvas.height = 4;
      const context = canvas.getContext("2d")!;
      context.fillStyle = `rgb(${fill}, 0, 0)`;
      context.fillRect(0, 0, 4, 4);
      const ref = media.frames.put({
        resource: preview,
        mimeType: "image/jpeg",
        bytes: frameBytes(fill),
        capturedAt: `frame-${fill}`,
      })!;
      onFrame(named ? ref : undefined);
    };
    const source: WorkspaceFrameSource = (canvas, events) => {
      events.onStatus("live");
      paint(canvas, events.onFrame, 1);
      paints.push((target) => paint(target, events.onFrame, 2));
      return () => {
        // A frame already decoding paints after the transport stops, as a late frame can.
        queueMicrotask(() => paints.shift()?.(canvas));
      };
    };
    function FramePanel({ actions, labels }: WorkspacePanelProps) {
      const host = useWorkspaceHost();
      const [live, setLive] = useState(true);
      const [observation, setObservation] = useState<WorkspaceObservation | null>(null);
      return (
        <WorkspaceHostContext value={{ ...host, canReadScreens: true }}>
          <button type="button" onClick={() => setLive(false)}>
            {labels.pause}
          </button>
          <button
            type="button"
            disabled={observation === null}
            onClick={() => observation && actions.attachObservation(observation)}
          >
            {labels.attach}
          </button>
          <div style={{ width: 40, height: 40 }}>
            <WorkspaceFrameView
              resource={preview}
              label="Preview"
              source={source}
              sourceKey="test"
              live={live}
              onObservationChange={setObservation}
            />
          </div>
        </WorkspaceHostContext>
      );
    }
    const framePanel: RegisteredWorkspacePanel = {
      ...entry,
      id: "t3/frames/pane",
      Component: FramePanel,
    };
    const frameRegistrations = { diagnostics: [], workspacePanels: [framePanel] };
    const frameRegistry = {
      getSnapshot: () => frameRegistrations,
      subscribe: () => () => {},
      reportRenderFailure: () => {},
    } as unknown as ComposerUiRegistry;
    const mount = workspacePanelMount({
      contributionId: framePanel.id,
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: snapshot("live", []),
      canReadFiles: true,
      attach: { maxBytes: 65_536 },
    })!;
    const attached: Array<{ name: string; bytes: Uint8Array }> = [];
    const methods: string[] = [];
    let attach: { maxBytes: number } | null = { maxBytes: 65_536 };
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({ sourceThreadIds: ["t"], canReadFiles: true, attach }),
          open: () => true,
          readFile: async () => null,
          media,
          attachImage: (image) => (attached.push(image), true),
        }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => {
      if (message._tag === "request") methods.push(message.method);
      host.receive(JSON.stringify(message));
    });
    client.post({ _tag: "ready" });
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={frameRegistry} locale="en" />,
    );
    // Frame A shows; pausing captures it, and frame B then paints late and is relayed too.
    await screen.getByRole("button", { name: "Pause" }).click();
    const attachButton = screen.getByRole("button", { name: "Attach context" });
    await expect.element(attachButton).toBeEnabled();
    await expect.poll(() => paints.length).toBe(0);
    await attachButton.click();
    await expect.poll(() => attached.length).toBe(1);
    expect(attached[0]!.bytes).toEqual(frameBytes(1));
    expect(methods).toEqual(["workspace.attachObservation"]);

    // The host refusing after the plugin heard "completed" shows in the panel. A reference resolves
    // once, so this second attach sends the capture's bytes, which the revoked grant refuses.
    attach = null;
    await attachButton.click();
    await expect
      .poll(() => document.querySelector('[role="alert"]')?.textContent)
      .toBe(
        "Couldn't add this to the draft. This connection can't add context to the draft.Dismiss",
      );
    attach = { maxBytes: 65_536 };
    await screen.getByRole("button", { name: "Dismiss" }).click();
    await expect.poll(() => document.querySelector('[role="alert"]')).toBeNull();
  });

  it("sends a capture the host never relayed as its own bytes in parts", async () => {
    const preview = {
      kind: "device" as const,
      environmentId: "env",
      threadId: "t",
      hostId: "h",
      deviceId: "d",
      platform: "ios" as const,
      name: "Phone",
    };
    function CapturePanel({ actions }: WorkspacePanelProps) {
      const host = useWorkspaceHost();
      return (
        <button
          type="button"
          onClick={() => {
            const captured = host.captures.capture({
              id: "large",
              label: "Phone",
              resource: preview,
              text: "",
              connection: host.connection!,
              image: {
                blob: new Blob([new Uint8Array(1_500_000).fill(9)], { type: "image/png" }),
                capturedAt: "now",
              },
            });
            if (captured) actions.attachObservation(captured.observation);
          }}
        >
          Capture
        </button>
      );
    }
    const capturePanel: RegisteredWorkspacePanel = {
      ...entry,
      id: "t3/capture/pane",
      Component: CapturePanel,
    };
    const captureRegistrations = { diagnostics: [], workspacePanels: [capturePanel] };
    const captureRegistry = {
      getSnapshot: () => captureRegistrations,
      subscribe: () => () => {},
      reportRenderFailure: () => {},
    } as unknown as ComposerUiRegistry;
    const mount = workspacePanelMount({
      contributionId: capturePanel.id,
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: snapshot("live", []),
      canReadFiles: true,
      attach: { maxBytes: 65_536 },
    })!;
    const media = createWorkspacePanelMedia();
    const attached: Array<{ bytes: Uint8Array }> = [];
    const sizes: number[] = [];
    const methods: string[] = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({
            sourceThreadIds: ["t"],
            canReadFiles: true,
            attach: { maxBytes: 65_536 },
          }),
          open: () => true,
          readFile: async () => null,
          media,
          attachImage: (image) => (attached.push(image), true),
        }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => {
      const raw = JSON.stringify(message);
      sizes.push(raw.length);
      if (message._tag === "request") methods.push(message.method);
      host.receive(raw);
    });
    client.post({ _tag: "ready" });
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={captureRegistry} locale="en" />,
    );
    await screen.getByRole("button", { name: "Capture" }).click();
    await expect.poll(() => attached.length).toBe(1);
    expect(attached[0]!.bytes.length).toBe(1_500_000);
    expect(methods).toEqual(["workspace.imagePart", "workspace.imagePart"]);
    expect(Math.max(...sizes)).toBeLessThan(2 * 1024 * 1024);
  });
});
