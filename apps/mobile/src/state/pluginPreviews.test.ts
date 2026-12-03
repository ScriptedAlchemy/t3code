import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => undefined }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));
vi.mock("./server", () => ({ serverEnvironment: {} }));

const { pluginPreviewFrameUrl } = await import("./pluginPreviews");

const INPUT = {
  environmentId: "env_1",
  threadId: "thread_1",
  sessionId: "session_1",
  incarnation: "incarnation_1",
};

describe("pluginPreviewFrameUrl", () => {
  it("is null until hub access resolves", () => {
    expect(pluginPreviewFrameUrl(null, INPUT)).toBeNull();
  });

  it("targets the frame endpoint with the session input and the hub ticket", () => {
    const url = new URL(
      pluginPreviewFrameUrl(
        { httpBase: "https://hub.example/api/plugin-preview", query: { ticket: "single-use" } },
        INPUT,
      )!,
    );
    expect(url.pathname).toBe("/api/plugin-preview/frame");
    expect(url.searchParams.get("ticket")).toBe("single-use");
    expect(url.searchParams.get("sessionId")).toBe("session_1");
    expect(url.searchParams.get("incarnation")).toBe("incarnation_1");
    expect(url.searchParams.get("environmentId")).toBe("env_1");
    expect(url.searchParams.get("threadId")).toBe("thread_1");
  });

  it("needs no query string when the hub grants access without a ticket", () => {
    expect(pluginPreviewFrameUrl({ httpBase: "http://127.0.0.1:1/x", query: {} }, INPUT)).toBe(
      "http://127.0.0.1:1/x/frame?environmentId=env_1&threadId=thread_1&sessionId=session_1&incarnation=incarnation_1",
    );
  });
});
