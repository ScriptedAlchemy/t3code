import { describe, expect, it, vi } from "vite-plus/test";

import { loadRuntimeUiPluginSelection, resolveRuntimeUiPluginSelection } from "./runtimeSelection";

const page = "https://app.example.test/settings";
const descriptor = "/t3-ui-plugins.json";

const jsonResponse = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

describe("runtime UI plugin selection descriptor", () => {
  it.each([descriptor, "https://app.example.test/t3-ui-plugins.json"])(
    "resolves a same-origin descriptor at %s",
    (href) => {
      expect(resolveRuntimeUiPluginSelection(href, page)).toBe(
        "https://app.example.test/t3-ui-plugins.json",
      );
    },
  );

  it.each([
    "https://plugins.example.test/t3-ui-plugins.json",
    "http://app.example.test/t3-ui-plugins.json",
    "https://app.example.test:444/t3-ui-plugins.json",
    "https://app.example.test.evil.com/t3-ui-plugins.json",
  ])("refuses a descriptor outside the application origin at %s", (href) => {
    expect(() => resolveRuntimeUiPluginSelection(href, page)).toThrow(
      "The t3-ui-plugins descriptor must be served from the application's origin.",
    );
  });

  it.each([
    "file:///t3-ui-plugins.json",
    "data:application/json,%7B%7D",
    "blob:https://app.example.test/x",
  ])("refuses a descriptor over a protocol the page cannot vouch for at %s", (href) => {
    expect(() => resolveRuntimeUiPluginSelection(href, page)).toThrow(
      "must be served from the application's origin",
    );
  });

  it.each([
    "t3code://other/t3-ui-plugins.json",
    "t3code-dev://app/t3-ui-plugins.json",
    "file:///t3-ui-plugins.json",
    "data:application/json,%7B%7D",
    "https://app.example.test/t3-ui-plugins.json",
  ])("refuses an opaque-origin collision on the Electron desktop origin at %s", (href) => {
    expect(() => resolveRuntimeUiPluginSelection(href, "t3code://app/")).toThrow(
      "must be served from the application's origin",
    );
  });

  it.each([
    ["t3code://app/", "t3code://app/t3-ui-plugins.json"],
    ["t3code-dev://app/index.html", "/t3-ui-plugins.json"],
  ])("resolves a descriptor on the desktop origin %s", (pageHref, href) => {
    expect(resolveRuntimeUiPluginSelection(href, pageHref)).toMatch(
      /^t3code(-dev)?:\/\/app\/t3-ui-plugins\.json$/,
    );
  });

  it.each(["file:///index.html", "data:text/html,<html></html>", "about:blank"])(
    "refuses every descriptor when the page itself is served from %s",
    (pageHref) => {
      expect(() => resolveRuntimeUiPluginSelection(descriptor, pageHref)).toThrow();
    },
  );

  it("refuses a descriptor URL that carries credentials", () => {
    expect(() =>
      resolveRuntimeUiPluginSelection("https://user:pw@app.example.test/t3-ui-plugins.json", page),
    ).toThrow("descriptor URL cannot contain credentials");
  });

  it("loads the descriptor document without interpreting it", async () => {
    const body = { format: 1, plugins: [] };
    const fetcher = vi
      .fn<(input: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(jsonResponse(body));
    const loaded = await loadRuntimeUiPluginSelection(descriptor, page, fetcher);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://app.example.test/t3-ui-plugins.json",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(loaded).toBe(body);
  });

  it("does not request a cross-origin descriptor", async () => {
    const fetcher = vi.fn<(input: string, init: RequestInit) => Promise<Response>>();
    await expect(
      loadRuntimeUiPluginSelection(
        "https://plugins.example.test/t3-ui-plugins.json",
        page,
        fetcher,
      ),
    ).rejects.toThrow("must be served from the application's origin");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("refuses to follow a redirect instead of trusting where it leads", async () => {
    const fetcher = vi
      .fn<(input: string, init: RequestInit) => Promise<Response>>()
      .mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(loadRuntimeUiPluginSelection(descriptor, page, fetcher)).rejects.toThrow(
      "Failed to fetch",
    );
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://app.example.test/t3-ui-plugins.json",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("reports a descriptor the deployment cannot serve", async () => {
    const fetcher = vi
      .fn<(input: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue(jsonResponse({}, 404));
    await expect(loadRuntimeUiPluginSelection(descriptor, page, fetcher)).rejects.toThrow(
      "could not be loaded (404)",
    );
  });

  it("reports a descriptor that is not JSON", async () => {
    const fetcher = vi
      .fn<(input: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token <")),
      } as unknown as Response);
    await expect(loadRuntimeUiPluginSelection(descriptor, page, fetcher)).rejects.toThrow(
      "Unexpected token <",
    );
  });
});
