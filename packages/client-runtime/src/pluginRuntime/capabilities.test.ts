import { describe, expect, it } from "@rstest/core";

import { capabilityAdmission, capabilityHandlers } from "./capabilities.ts";
import type { PluginRuntimeMethod, PluginRuntimeMount } from "./protocol.ts";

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

/** The host's admission, with no update since the mount and no command result yet. */
const admit = (mount: PluginRuntimeMount, method: PluginRuntimeMethod, params: unknown) =>
  capabilityAdmission(mount, method, params, { latest: mount, commandSettled: false });

describe("plugin capabilities", () => {
  it("admits a workspace call only by the capability's own rule, for its own environment", () => {
    expect(admit(panel, "workspace.openResource", { resource: resource("env") })).toBe(true);
    expect(admit(panel, "workspace.readResource", { resource: resource("other") })).toBe(false);
    // Later image parts name only their transfer, which the first part's checks admitted.
    expect(admit(panel, "workspace.imagePart", {})).toBe(true);
    // Another surface never gets a workspace call through, whatever it names.
    const view = { ...panel, surface: "view" } as unknown as PluginRuntimeMount;
    expect(admit(view, "workspace.openResource", { resource: resource("env") })).toBe(false);
  });

  it("leaves a method no capability owns to the host's own rules", () => {
    expect(admit(panel, "feature.invoke", {})).toBeUndefined();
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
    expect(admit(browser, "browser.navigate", { url: "https://docs.example/" })).toBe(true);
    expect(admit(browser, "browser.reload", {})).toBe(true);
    expect(admit(panel, "browser.navigate", { url: "https://docs.example/" })).toBe(false);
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

  it("admits composer calls by the host's own rule, against the latest draft and result", () => {
    const composer = {
      draftKey: "env:t",
      revision: 0,
      text: "",
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default",
      planModeAvailable: false,
      modelSelection: null,
      availableModels: [],
    };
    const command = {
      surface: "command",
      composer,
      thread: null,
    } as unknown as PluginRuntimeMount;
    const edit = { text: "x" };
    expect(admit(command, "composer.replaceText", edit)).toBe(true);
    // A command that reported its result edits nothing more.
    expect(
      capabilityAdmission(command, "composer.replaceText", edit, {
        latest: command,
        commandSettled: true,
      }),
    ).toBe(false);
    // A composer part is judged by the draft the host last sent it, not the one it mounted with.
    const part = { surface: "composer.surface", composer } as unknown as PluginRuntimeMount;
    const locked = { ...part, composer: { ...composer, canEdit: false } } as PluginRuntimeMount;
    expect(
      capabilityAdmission(part, "composer.replaceText", edit, {
        latest: locked,
        commandSettled: false,
      }),
    ).toBe(false);
    expect(admit(part, "composer.replaceText", edit)).toBe(true);
    // Another surface makes no composer call.
    expect(admit(panel, "composer.replaceText", edit)).toBe(false);
  });

  it("answers composer calls only through a client's native composer, never a stand-in", async () => {
    const command = { surface: "command" } as unknown as PluginRuntimeMount;
    // No native composer: no handler, so the host answers unavailable.
    expect(capabilityHandlers(command, {})["composer.replaceText"]).toBeUndefined();
    expect(capabilityHandlers(command, { composer: {} })["composer.replaceText"]).toBeUndefined();
    const writes: string[] = [];
    const view = {
      text: "",
      revision: 0,
      attachmentCount: 0,
      canEdit: true,
      canSubmit: true,
      disabledReason: null,
      isRunning: false,
      interactionMode: "default" as const,
      planModeAvailable: false,
      modelSelection: null,
      availableModels: [],
      canChoose: true,
      compactionAvailable: false,
      canStartTurn: false,
      proposedPlanId: null,
      canStartNewThread: false,
    };
    const handlers = capabilityHandlers(command, {
      composer: {
        target: () => ({
          read: () => view,
          write: (text) => void writes.push(text),
          submit: () => false,
          chooseMode: () => false,
          chooseModel: () => false,
          compact: () => false,
          startTurn: async () => false,
        }),
      },
    });
    expect(
      await handlers["composer.replaceText"]!({ text: "fix" }, new AbortController().signal),
    ).toEqual({
      ok: true,
    });
    expect(writes).toEqual(["fix"]);
    expect(await handlers["composer.requestSubmit"]!({}, new AbortController().signal)).toEqual({
      ok: false,
      code: "refused",
    });
  });

  it("keeps a drafts page to its own environment's outbox and rewind copies", async () => {
    const drafts = { surface: "composer.drafts", environmentId: "env", admitted: [] } as const;
    const acted: string[] = [];
    const handlers = capabilityHandlers(drafts, {
      composer: {
        drafts: {
          outboxHolds: (environmentId, id) => environmentId === "env" && id === "waiting",
          rewindCopies: async () => [
            { commandId: "a", environmentId: "env", threadId: "t" },
            { commandId: "b", environmentId: "elsewhere", threadId: "t" },
            { commandId: "c", environmentId: "env", threadId: "t" },
          ],
          putBack: (copy) => {
            acted.push(`put ${copy.commandId}`);
            return null;
          },
          discard: async (copy) => {
            acted.push(`discard ${copy.commandId}`);
          },
          // The user is using or discarding copy "a" and "b" now, so only scope decides here.
          acting: ({ commandId }) => commandId !== "c",
        },
      },
    });
    const signal = new AbortController().signal;
    expect(await handlers["drafts.askDelivery"]!({ id: "waiting" }, signal)).toBe(false);
    expect(await handlers["drafts.askDelivery"]!({ id: "sent" }, signal)).toBe(true);
    await handlers["drafts.rewindPutBack"]!({ commandId: "a", threadId: "t" }, signal);
    await handlers["drafts.rewindPutBack"]!({ commandId: "b", threadId: "t" }, signal);
    await handlers["drafts.rewindDiscard"]!({ commandId: "b", threadId: "t" }, signal);
    expect(acted).toEqual(["put a"]);
    // A copy of this environment that no open action of the user's names is never touched.
    await handlers["drafts.rewindDiscard"]!({ commandId: "c", threadId: "t" }, signal);
    expect(acted).toEqual(["put a"]);
    // A drafts mount without the app's services answers unavailable.
    expect(capabilityHandlers(drafts, {})["drafts.rewindPutBack"]).toBeUndefined();
  });

  it("admits a view preference only from a host view, for a plugin its mount admitted", () => {
    const linked = {
      surface: "view",
      view: "thread.linked-items",
      admitted: [{ pluginId: "acme/a", releaseId: "r" }],
    } as unknown as PluginRuntimeMount;
    const save = (pluginId: string) => ({ pluginId, key: "k", value: 1 });
    expect(admit(linked, "view.setPreference", save("acme/a"))).toBe(true);
    expect(admit(linked, "view.setPreference", save("acme/b"))).toBe(false);
    const details = { ...linked, view: "thread.details" } as unknown as PluginRuntimeMount;
    expect(admit(details, "view.setPreference", save("acme/a"))).toBe(true);
    // A settings section shares the view surface but keeps no plugin choices.
    const section = { ...linked, view: "settings.section" } as unknown as PluginRuntimeMount;
    expect(admit(section, "view.setPreference", save("acme/a"))).toBe(false);
    expect(admit(panel, "view.setPreference", save("acme/a"))).toBe(false);
  });

  it("gives a host view the preference handler only when the client keeps choices", () => {
    const linked = {
      surface: "view",
      view: "thread.linked-items",
      scope: { environmentId: "env", projectId: null, threadId: null },
      admitted: [{ pluginId: "acme/a", releaseId: "r" }],
    } as unknown as PluginRuntimeMount;
    const preferences = { set: () => true };
    expect(Object.keys(capabilityHandlers(linked, {}))).toEqual([]);
    expect(Object.keys(capabilityHandlers(linked, { views: { preferences } }))).toEqual([
      "view.setPreference",
    ]);
    expect(Object.keys(capabilityHandlers(panel, { views: { preferences } }))).toEqual([]);
  });
});
