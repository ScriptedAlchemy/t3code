import { describe, expect, it } from "@rstest/core";

import { capabilityAdmission, capabilityHandlers } from "./capabilities.ts";
import type { PluginRuntimeMount } from "./protocol.ts";

const panel = {
  surface: "workspace.panel",
  scope: { environmentId: "env", projectId: "p", threadId: "t" },
} as unknown as PluginRuntimeMount;
const resource = (environmentId: string) => ({
  kind: "file",
  environmentId,
  threadId: "t",
  path: "README.md",
});

describe("plugin capabilities", () => {
  it("admits a workspace call only by the capability's own rule, for its own environment", () => {
    expect(
      capabilityAdmission(panel, "workspace.openResource", { resource: resource("env") }),
    ).toBe(true);
    expect(
      capabilityAdmission(panel, "workspace.readResource", { resource: resource("other") }),
    ).toBe(false);
    // Later image parts name only their transfer, which the first part's checks admitted.
    expect(capabilityAdmission(panel, "workspace.imagePart", {})).toBe(true);
    // Another surface never gets a workspace call through, whatever it names.
    const view = { ...panel, surface: "view" } as unknown as PluginRuntimeMount;
    expect(capabilityAdmission(view, "workspace.openResource", { resource: resource("env") })).toBe(
      false,
    );
  });

  it("leaves a method no capability owns to the host's own rules", () => {
    expect(capabilityAdmission(panel, "feature.invoke", {})).toBeUndefined();
  });

  it("gives a client's services as handlers, and nothing for a service it does not have", () => {
    expect(Object.keys(capabilityHandlers(panel, {}))).toEqual([]);
    const handlers = capabilityHandlers(panel, {
      workspace: {
        access: () => ({ sourceThreadIds: ["t"], canReadFiles: true }),
        open: () => true,
        readFile: async () => ({ text: "hello", truncated: false }),
      },
    });
    expect(Object.keys(handlers)).toEqual(
      expect.arrayContaining(["workspace.openResource", "workspace.readResource"]),
    );
    // Only the capability's own methods: a workspace service never answers another capability's call.
    expect(Object.keys(handlers).every((method) => method.startsWith("workspace."))).toBe(true);
    // A mount of another surface gets no workspace handlers even when the client has the service.
    const view = { ...panel, surface: "view" } as unknown as PluginRuntimeMount;
    expect(
      Object.keys(
        capabilityHandlers(view, {
          workspace: {
            access: () => ({ sourceThreadIds: [], canReadFiles: false }),
            open: () => false,
            readFile: async () => null,
          },
        }),
      ),
    ).toEqual([]);
  });

  it("admits browser calls from a browser mount only, and answers them from the client's services", () => {
    const browser = { ...panel, surface: "browser" } as unknown as PluginRuntimeMount;
    expect(capabilityAdmission(browser, "browser.navigate", { url: "https://docs.example/" })).toBe(
      true,
    );
    expect(capabilityAdmission(browser, "browser.reload", {})).toBe(true);
    expect(capabilityAdmission(panel, "browser.navigate", { url: "https://docs.example/" })).toBe(
      false,
    );
    // Without the client's browser services there is no handler, so the call is unavailable.
    expect(Object.keys(capabilityHandlers(browser, {}))).toEqual([]);
    const services = {
      binding: { key: "k", runtimeTabId: "tab", connection: {} },
      read: () => ({ state: undefined as never, binding: null }),
      stream: () => null,
      denies: () => false,
      subscribe: () => () => {},
    };
    expect(Object.keys(capabilityHandlers(browser, { browser: services })).sort()).toEqual([
      "browser.navigate",
      "browser.reload",
    ]);
    // Another surface gets no browser handlers even when the client has the services.
    expect(Object.keys(capabilityHandlers(panel, { browser: services }))).toEqual([]);
  });
});
