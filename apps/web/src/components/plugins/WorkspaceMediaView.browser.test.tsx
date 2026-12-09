import type { DeviceFrameSink } from "@t3tools/client-runtime/device/frame";
import type { DeviceStreamEvents, DeviceStreamTarget } from "@t3tools/client-runtime/device/stream";
import type {
  PreviewStreamEvents,
  PreviewStreamTarget,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { WorkspaceObservation, WorkspaceResource } from "@t3tools/plugin-api/ui";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { act, render } from "../../../test/render";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { WorkspaceMediaView } from "./WorkspaceMediaView";
import { browserWorkspaceMediaSource, deviceWorkspaceMediaSource } from "./workspaceMediaSources";
import { createWorkspaceObservationOwner } from "./workspaceObservations";

const mocks = vi.hoisted(() => ({ browser: vi.fn(), device: vi.fn() }));
vi.mock(import("@t3tools/client-runtime/preview/server-browser-stream"), async (original) => ({
  ...(await original()),
  createPreviewStreamClient: mocks.browser,
}));
vi.mock("@t3tools/client-runtime/device/stream", () => ({
  createDeviceStreamClient: mocks.device,
}));

function setup(resource: WorkspaceResource) {
  mocks.browser.mockReset();
  mocks.device.mockReset();
  const scope = {
    environmentId: resource.environmentId,
    projectId: "project-a",
    threadId: resource.threadId,
  };
  const connection = {};
  const resourceAllowed = () => true;
  const captures = createWorkspaceObservationOwner(scope);
  const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
  return {
    resource,
    host: {
      scope,
      captures,
      connection,
      resourceAllowed,
      canCapture: true,
      canReadFiles: true,
      canReadScreens: true,
    },
    current: { scope, connection, resourceAllowed, canAttach: true },
    observations,
    nextObservation() {
      const next = Promise.withResolvers<WorkspaceObservation>();
      observations.mockImplementation((observation) => {
        if (observation) next.resolve(observation);
      });
      return next.promise;
    },
    access: {
      httpBase: "https://example.test/media",
      wsBase: "wss://example.test/media",
      query: {},
      credentials: false,
    },
  };
}

function pixel(canvas: HTMLCanvasElement, x = 0, y = 0) {
  return [...canvas.getContext("2d")!.getImageData(x, y, 1, 1).data];
}

async function jpeg(color: string) {
  const canvas = document.createElement("canvas");
  canvas.width = 8;
  canvas.height = 8;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, 8, 8);
  const blob = await new Promise<Blob>((resolve) =>
    canvas.toBlob((value) => resolve(value!), "image/jpeg"),
  );
  return blob.arrayBuffer();
}

async function imagePixel(blob: Blob, x = 0, y = 0) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return pixel(canvas, x, y);
}

describe("workspace media observations", () => {
  it("freezes the painted browser frame before a late decode, retains it through ticket renewal and revokes it on resume or read loss", async () => {
    const fixture = setup({
      kind: "preview",
      environmentId: "environment-a",
      threadId: "thread-a",
      tabId: "browser-a",
    });
    const connections: {
      events: PreviewStreamEvents;
      stop: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
    }[] = [];
    mocks.browser.mockImplementation(
      (_target: PreviewStreamTarget, events: PreviewStreamEvents) => {
        const client = { events, stop: vi.fn(), send: vi.fn() };
        connections.push(client);
        return client;
      },
    );
    const source = browserWorkspaceMediaSource({
      access: fixture.access,
      threadId: fixture.resource.threadId,
      tabId: "browser-a",
      onUnauthorized: vi.fn(),
    });
    const view = (live: boolean, canReadScreens = true, sourceKey = "ticket-one") => (
      <WorkspaceHostContext value={{ ...fixture.host, canReadScreens }}>
        <div className="flex h-100 flex-col">
          <WorkspaceMediaView
            resource={fixture.resource}
            label="Browser frame"
            source={source}
            sourceKey={sourceKey}
            live={live}
            onObservationChange={fixture.observations}
          />
        </div>
      </WorkspaceHostContext>
    );
    const red = await jpeg("#ff0000");
    const blue = await jpeg("#0000ff");
    // This observer has no navigation and needs no test router.
    await using screen = await render(view(true), { router: false });
    const canvas = screen.container.querySelector("canvas")!;
    await act(() => connections[0]!.events.onFrame(red));
    await vi.waitFor(() => expect(pixel(canvas)[0]).toBeGreaterThan(240));
    expect(fixture.observations.mock.calls.filter(([value]) => value !== null)).toEqual([]);

    const delayedBitmap = await createImageBitmap(new Blob([blue], { type: "image/jpeg" }));
    let finishDecode!: (bitmap: ImageBitmap) => void;
    const delayedDecode = new Promise<ImageBitmap>((resolve) => {
      finishDecode = resolve;
    });
    using _decode = vi.spyOn(globalThis, "createImageBitmap").mockReturnValueOnce(delayedDecode);
    await act(() => connections[0]!.events.onFrame(blue));
    const firstObservation = fixture.nextObservation();
    await act(() =>
      screen
        .getByRole("img")
        .element()
        .dispatchEvent(new WheelEvent("wheel", { bubbles: true })),
    );
    expect(connections[0]!.stop).toHaveBeenCalledOnce();
    await screen.rerender(view(false));
    await act(async () => {
      finishDecode(delayedBitmap);
      await delayedDecode;
    });
    const first = await firstObservation;
    expect(first.resource).toEqual(fixture.resource);
    expect(fixture.observations.mock.calls.at(-1)?.[0]).toBe(first);
    const capture = fixture.host.captures.resolve(first, fixture.current);
    expect(capture).toHaveProperty("image");
    if ("status" in capture || !capture.image) throw new Error("Expected the frozen image");
    expect((await imagePixel(capture.image.blob))[0]).toBeGreaterThan(240);
    expect(pixel(canvas)[2]).toBeLessThan(10);

    await screen.rerender(view(false, true, "ticket-two"));
    expect(fixture.host.captures.resolve(first, fixture.current)).toBe(capture);
    expect(connections).toHaveLength(1);
    await screen.rerender(view(true, true, "ticket-two"));
    expect(fixture.host.captures.resolve(first, fixture.current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    await act(() => connections[1]!.events.onFrame(blue));
    await vi.waitFor(() => expect(pixel(canvas)[2]).toBeGreaterThan(240));
    let finishCapture!: BlobCallback;
    using _encode = vi
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementationOnce((callback) => {
        finishCapture = callback;
      });
    await screen.rerender(view(false, true, "ticket-two"));
    await screen.rerender(view(true, true, "ticket-two"));
    await act(() => finishCapture(capture.image!.blob));
    expect(fixture.observations.mock.calls.at(-1)?.[0]).toBeNull();
    const latestObservation = fixture.nextObservation();
    await screen.rerender(view(false, true, "ticket-two"));
    const latest = await latestObservation;
    expect(latest.resource).toEqual(fixture.resource);
    expect(latest.id).not.toBe(first.id);
    expect(fixture.observations.mock.calls.at(-1)?.[0]).toBe(latest);
    expect(fixture.host.captures.resolve(latest, fixture.current)).toHaveProperty("image");
    await screen.rerender(view(false, false, "ticket-two"));
    expect(fixture.host.captures.resolve(latest, fixture.current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    for (const connection of connections) expect(connection.send).not.toHaveBeenCalled();
  });

  it("captures the displayed device orientation once paused and releases the immutable image when its view unmounts", async () => {
    const fixture = setup({
      kind: "device",
      environmentId: "environment-a",
      threadId: "thread-a",
      hostId: "host-a",
      deviceId: "device-a",
      platform: "ios",
      name: "Test phone",
    });
    let sink: DeviceFrameSink | undefined;
    let events: DeviceStreamEvents | undefined;
    const client = { start: vi.fn(), stop: vi.fn(), setMjpegImage: vi.fn() };
    mocks.device.mockImplementation(
      (_target: DeviceStreamTarget, output: DeviceFrameSink, callbacks: DeviceStreamEvents) => {
        sink = output;
        events = callbacks;
        return client;
      },
    );
    const source = deviceWorkspaceMediaSource({
      access: fixture.access,
      platform: "ios",
      deviceId: "device-a",
      serveSimOnly: false,
      onUnauthorized: vi.fn(),
    });
    const deviceObservation = fixture.nextObservation();
    // This observer has no navigation and needs no test router.
    await using screen = await render(
      <WorkspaceHostContext value={fixture.host}>
        <div className="flex h-100 flex-col">
          <WorkspaceMediaView
            resource={fixture.resource}
            label="Device frame"
            source={source}
            sourceKey="device-one"
            live={false}
            onObservationChange={fixture.observations}
          />
        </div>
      </WorkspaceHostContext>,
      { router: false },
    );
    const raw = document.createElement("canvas");
    raw.width = 2;
    raw.height = 4;
    const context = raw.getContext("2d")!;
    context.fillStyle = "#0000ff";
    context.fillRect(0, 0, 2, 2);
    context.fillStyle = "#ff0000";
    context.fillRect(0, 2, 2, 2);
    await act(() => {
      events!.onScreen({ width: 2, height: 4, orientation: "landscape_left" });
      sink!.present(raw, 2, 4);
    });
    const observation = await deviceObservation;
    expect(observation.resource).toEqual(fixture.resource);
    expect(fixture.observations.mock.calls.at(-1)?.[0]).toBe(observation);
    const canvas = screen.container.querySelector("canvas")!;
    expect([canvas.width, canvas.height]).toEqual([4, 2]);
    const capture = fixture.host.captures.resolve(observation, fixture.current);
    if ("status" in capture || !capture.image) throw new Error("Expected the frozen image");
    expect(await imagePixel(capture.image.blob, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(await imagePixel(capture.image.blob, 3, 0)).toEqual([0, 0, 255, 255]);
    context.fillStyle = "#00ff00";
    context.fillRect(0, 0, 2, 4);
    expect(sink!.present(raw, 2, 4)).toBe(false);
    expect(pixel(canvas)).toEqual([255, 0, 0, 255]);
    expect(client.stop).toHaveBeenCalledOnce();
    await screen.unmount();
    expect(fixture.host.captures.resolve(observation, fixture.current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });
});
