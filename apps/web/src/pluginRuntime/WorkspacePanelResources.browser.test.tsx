import { createPluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { createPluginRuntimeHost } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  pluginRuntimeDelivery,
  type PluginRuntimeInbound,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  workspacePanelHandlers,
  workspacePanelMount,
} from "@t3tools/client-runtime/pluginRuntime/workspacePanel";
import { createWorkspaceActivityReader } from "@t3tools/client-runtime/pluginRuntime/workspacePanelActivity";
import type { WorkspaceFrameSink } from "@t3tools/client-runtime/pluginRuntime/workspacePanelFrames";
import { createWorkspacePanelMedia } from "@t3tools/client-runtime/pluginRuntime/workspacePanelMedia";
import type {
  ActivitySnapshot,
  WorkspaceObservation,
  WorkspacePanelProps,
} from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry, RegisteredWorkspacePanel } from "@t3tools/plugin-api/ui-registry";
import { describe, expect, it } from "@rstest/core";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState, useSyncExternalStore } from "react";

import { render } from "../../test/render";
import { PluginRuntimeSurface } from "./PluginRuntimeSurface";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const target = (kind: "diff" | "command", itemId: string) =>
  ({ kind, environmentId: "env", threadId: "t", itemId }) as const;
const activity: ActivitySnapshot = {
  scope,
  status: "live",
  sequence: 3,
  actors: [{ id: "a:t", label: "Thread", environmentId: "env", sourceThreadId: "t" }],
  entries: [
    ["change", "file_change", target("diff", "change")],
    ["run", "command_execution", target("command", "run")],
    ["huge", "file_change", target("diff", "huge")],
  ].map(([id, kind, resource]) => ({
    id: id as string,
    itemId: id as string,
    actorId: "a:t",
    runId: null,
    kind: kind as "file_change",
    title: id as string,
    status: "completed",
    updatedAt: "2026-12-31T00:00:00.000Z",
    targets: [resource as ReturnType<typeof target>],
  })),
  truncated: false,
};

/** Shows every target of the project's activity in the host's resource viewer. */
function Viewer({ activity: source, parts }: WorkspacePanelProps) {
  const current = useSyncExternalStore(source.subscribe, source.getSnapshot);
  return (
    <div>
      {current.entries.map((entry) => (
        <parts.ResourceView key={entry.id} resource={entry.targets[0]!} live={false} />
      ))}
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
  Component: Viewer,
};
const registrations = { diagnostics: [], workspacePanels: [entry] };
const registry = {
  getSnapshot: () => registrations,
  subscribe: () => () => {},
  reportRenderFailure: () => {},
} as unknown as ComposerUiRegistry;

const items: Record<string, unknown> = {
  change: {
    id: "change",
    type: "file_change",
    status: "completed",
    fileName: "src/a.ts",
    diffStr:
      "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n",
  },
  run: {
    id: "run",
    type: "command_execution",
    status: "completed",
    input: "pnpm test",
    output: "Tests 3 passed",
  },
  huge: {
    id: "huge",
    type: "file_change",
    status: "completed",
    fileName: "src/huge.ts",
    // Longer than the 512 KiB one viewer message carries.
    diffStr: "+".repeat(512 * 1024 + 1),
  },
};

describe("workspace panel resources in the runtime page", () => {
  it("shows recorded changes and command output through web's renderers over the native client's reads", async () => {
    const mount = workspacePanelMount({
      contributionId: entry.id,
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity,
      // Changes and output come from the turn item query, not from file access.
      canReadFiles: false,
      attach: null,
    })!;
    const reader = createWorkspaceActivityReader({
      registry: AtomRegistry.make(),
      turnItem: ({ input }) =>
        Atom.make(AsyncResult.success({ item: (items[input.itemId] ?? null) as never })),
    });
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({ sourceThreadIds: ["t"], canReadFiles: false }),
          open: () => false,
          readFile: async () => null,
          readActivity: reader,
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
    await expect.element(screen.getByText("+export const a = 2;")).toBeVisible();
    await expect.element(screen.getByText("-export const a = 1;")).toBeVisible();
    await expect.element(screen.getByText("Tests 3 passed")).toBeVisible();
    await expect
      .element(screen.getByText("This recorded change is too large to show here."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain(
      "Open this activity to see it on this device.",
    );
  });

  it("paints preview frames the native client relays, and stops its stream when the view leaves", async () => {
    const tab = { kind: "preview", environmentId: "env", threadId: "t", tabId: "tab" } as const;
    const previewActivity: ActivitySnapshot = {
      ...activity,
      entries: [{ ...activity.entries[0]!, id: "p", itemId: "p", targets: [tab] }],
    };
    const mount = workspacePanelMount({
      contributionId: entry.id,
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: previewActivity,
      canReadFiles: false,
      attach: null,
      screens: true,
    })!;
    const canvas = new OffscreenCanvas(3, 2);
    canvas.getContext("2d")!.fillRect(0, 0, 3, 2);
    const png = new Uint8Array(
      await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer(),
    );
    const streams: Array<{ sink: WorkspaceFrameSink; signal: AbortSignal }> = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({ sourceThreadIds: ["t"], canReadFiles: false, attach: null }),
          open: () => false,
          readFile: async () => null,
          frames: {
            open: (_resource, sink, signal) => void streams.push({ sink, signal }),
            permitted: () => true,
          },
        }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    client.post({ _tag: "ready" });
    const screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={registry} locale="en" />,
    );
    await expect.poll(() => streams.length).toBe(1);
    streams[0]!.sink.frame(png);
    await expect
      .poll(() => {
        const painted = screen.container.querySelector("canvas");
        return painted ? [painted.width, painted.height] : null;
      })
      .toEqual([3, 2]);
    expect(screen.container.textContent).not.toContain("This screen is unavailable");
    await screen.unmount();
    await expect.poll(() => streams[0]!.signal.aborted).toBe(true);
  });

  it("attaches the relayed frame the user paused on even after a newer frame of that screen arrives", async () => {
    const tab = { kind: "preview", environmentId: "env", threadId: "t", tabId: "tab" } as const;
    const pngOf = async (width: number, height: number) => {
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d")!.fillRect(0, 0, width, height);
      return new Uint8Array(
        await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer(),
      );
    };
    const seen = await pngOf(3, 2);
    const newer = await pngOf(5, 4);
    // Two viewers of one screen: the first pauses on what it shows, the second stays live.
    function TwoViewers({ parts, actions }: WorkspacePanelProps) {
      const [live, setLive] = useState(true);
      const [observation, setObservation] = useState<WorkspaceObservation | null>(null);
      return (
        <div>
          <button type="button" onClick={() => setLive(false)}>
            Hold
          </button>
          <button
            type="button"
            disabled={observation === null}
            onClick={() => observation && actions.attachObservation(observation)}
          >
            Attach held
          </button>
          <div data-testid="held">
            <parts.ResourceView resource={tab} live={live} onObservationChange={setObservation} />
          </div>
          <div data-testid="live">
            <parts.ResourceView resource={tab} live />
          </div>
        </div>
      );
    }
    const panel: RegisteredWorkspacePanel = {
      ...entry,
      id: "t3/frames/pane",
      Component: TwoViewers,
    };
    const panelRegistrations = { diagnostics: [], workspacePanels: [panel] };
    const panelRegistry = {
      getSnapshot: () => panelRegistrations,
      subscribe: () => () => {},
      reportRenderFailure: () => {},
    } as unknown as ComposerUiRegistry;
    const attach = { maxBytes: 65_536 };
    const mount = workspacePanelMount({
      contributionId: panel.id,
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: { ...activity, entries: [] },
      canReadFiles: false,
      attach,
      screens: true,
    })!;
    const media = createWorkspacePanelMedia();
    const streams: Array<{ sink: WorkspaceFrameSink; signal: AbortSignal }> = [];
    const attached: Array<{ name: string; mimeType: string; bytes: Uint8Array }> = [];
    const methods: string[] = [];
    let client: ReturnType<typeof createPluginRuntimeClient>;
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () =>
        workspacePanelHandlers({
          mount,
          access: () => ({ sourceThreadIds: ["t"], canReadFiles: false, attach }),
          open: () => false,
          readFile: async () => null,
          media,
          attachImage: (image) => (attached.push(image), true),
          frames: {
            open: (_resource, sink, signal) => void streams.push({ sink, signal }),
            permitted: () => true,
          },
        }),
      send: (message: PluginRuntimeInbound) => {
        const script = pluginRuntimeDelivery(message);
        client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
      },
      onState: () => {},
    });
    client = createPluginRuntimeClient((message) => {
      if (message._tag === "request" && message.method !== "workspace.watchFrames")
        methods.push(message.method);
      host.receive(JSON.stringify(message));
    });
    client.post({ _tag: "ready" });
    await using screen = await render(
      <PluginRuntimeSurface bridge={client} mount={mount} registry={panelRegistry} locale="en" />,
    );
    const size = (testId: string) => () => {
      const canvas = screen.container.querySelector(`[data-testid="${testId}"] canvas`);
      return canvas instanceof HTMLCanvasElement ? [canvas.width, canvas.height] : null;
    };
    await expect.poll(() => streams.length).toBe(2);
    for (const stream of streams) stream.sink.frame(seen);
    await expect.poll(size("held")).toEqual([3, 2]);
    await expect.poll(size("live")).toEqual([3, 2]);

    // The user holds what they see; the held view stops its stream and offers that frame.
    await screen.getByRole("button", { name: "Hold" }).click();
    const attachButton = screen.getByRole("button", { name: "Attach held" });
    await expect.element(attachButton).toBeEnabled();
    await expect.poll(() => streams.filter((stream) => stream.signal.aborted).length).toBe(1);

    // A newer frame of the same screen reaches the host and paints in the live view.
    streams.find((stream) => !stream.signal.aborted)!.sink.frame(newer);
    await expect.poll(size("live")).toEqual([5, 4]);
    expect(size("held")()).toEqual([3, 2]);

    await attachButton.click();
    await expect.poll(() => attached.length).toBe(1);
    // The host's own bytes of the held frame, by reference, not the newer one or a re-encode.
    expect(attached[0]!.bytes).toEqual(seen);
    expect(attached[0]!.mimeType).toBe("image/png");
    expect(methods).toEqual(["workspace.attachObservation"]);
  });
});
