import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import {
  availablePluginCommands,
  commandRuntimeHandlers,
  composerCommandHandlers,
  draftRevision,
  pluginCommandMount,
} from "./commands.ts";
import { pluginRuntimeContributions } from "./contributions.ts";
import { createPluginRuntimeHost, type PluginRuntimeCommandResult } from "./host.ts";
import {
  type PluginRuntimeComposer,
  type PluginRuntimeInbound,
  type PluginRuntimeMount,
  pluginRuntimeDelivery,
} from "./protocol.ts";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const composer: PluginRuntimeComposer = {
  draftKey: "env:t",
  revision: 3,
  text: "Fix",
  attachmentCount: 0,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
  interactionMode: "default",
};
const admitted = [{ pluginId: "example/plugin", releaseId: "1" }];

/** Connects a real runtime client to a real host over a native draft, as the WebView would. */
function connect(mount: PluginRuntimeMount, sendable = true) {
  const draft = { text: composer.text, revision: composer.revision, sent: 0 };
  const results: PluginRuntimeCommandResult[] = [];
  let client: ReturnType<typeof createPluginRuntimeClient>;
  const host = createPluginRuntimeHost({
    mount,
    theme: "light",
    locale: "en",
    handlers: () => commandRuntimeHandlers,
    composer: () =>
      composerCommandHandlers({
        read: () => ({ ...draft, canEdit: true, canSubmit: sendable }),
        write: (text) => {
          draft.text = text;
          draft.revision += 1;
        },
        submit: () => {
          draft.sent += 1;
          return true;
        },
      }),
    onCommandResult: (result) => results.push(result),
    send: (message: PluginRuntimeInbound) => {
      // Round-trip through the exact script the native view injects.
      const script = pluginRuntimeDelivery(message);
      client.receive(JSON.parse(/data:(".*")\}\)\);true;$/.exec(script)![1]!));
    },
    onState: () => {},
  });
  client = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
  return { client, draft, results };
}

const command = pluginCommandMount({ id: "example/plugin/tidy" }, scope, composer, admitted);

describe("plugin runtime commands", () => {
  it("applies a command's composer edits in order and refuses a stale revision", async () => {
    const { client, draft } = connect(command);
    expect(
      await client.request("composer.appendText", { text: " the build", expectedRevision: 3 }),
    ).toEqual({ ok: true });
    expect(
      await client.request("composer.replaceText", { text: "Stale", expectedRevision: 3 }),
    ).toEqual({
      ok: false,
      code: "refused",
    });
    expect(await client.request("composer.requestSubmit", { expectedRevision: 4 })).toEqual({
      ok: true,
    });
    expect(draft).toEqual({ text: "Fix the build", revision: 4, sent: 1 });
  });

  it("refuses a submit the composer cannot send", async () => {
    const { client, draft } = connect(command, false);
    expect(await client.request("composer.requestSubmit", {})).toEqual({
      ok: false,
      code: "refused",
    });
    expect(draft.sent).toBe(0);
  });

  it("reports one result and takes no composer edit after it", async () => {
    const { client, draft, results } = connect(command);
    client.post({ _tag: "commandResult", result: "completed" });
    client.post({ _tag: "commandResult", result: "failed" });
    expect(results).toEqual(["completed"]);
    expect(await client.request("composer.appendText", { text: "late" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(draft.text).toBe("Fix");
  });

  it("refuses composer edits without a composer and from any other surface", async () => {
    const noComposer = connect(
      pluginCommandMount({ id: "example/plugin/tidy" }, scope, null, admitted),
    );
    expect(await noComposer.client.request("composer.appendText", { text: "x" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    const view = connect({
      surface: "view",
      view: "thread.linked-items",
      scope,
      data: { items: [] },
      admitted,
    });
    expect(await view.client.request("composer.replaceText", { text: "x" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    view.client.post({ _tag: "commandResult", result: "completed" });
    expect(view.results).toEqual([]);
  });

  it("lists a release's commands and offers each only where its scope is open", () => {
    const commands = pluginRuntimeContributions({
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            format: 1,
            pluginId: "example/plugin",
            releaseId: "1",
            hostApiVersion: "1",
            reactVersion: "19.3.0",
            effectVersion: "4.0.0",
            contributions: [
              { localId: "env", kind: "command", title: "Env", scope: "environment", order: 0 },
              { localId: "proj", kind: "command", title: "Project", scope: "project", order: 1 },
              { localId: "thread", kind: "command", title: "Thread", scope: "thread", order: 2 },
              { localId: "draft", kind: "command", title: "Draft", scope: "composer", order: 3 },
            ],
            artifacts: {
              web: {
                entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
                expose: "./ui",
              },
            },
          },
        },
      ],
    });
    expect(commands.map(({ id, surface }) => [id, surface])).toEqual([
      ["example/plugin/env", "command"],
      ["example/plugin/proj", "command"],
      ["example/plugin/thread", "command"],
      ["example/plugin/draft", "command"],
    ]);
    const ids = (
      at: Parameters<typeof availablePluginCommands>[1],
      open: Parameters<typeof availablePluginCommands>[2],
    ) => availablePluginCommands(commands, at, open).map(({ title }) => title);
    expect(ids(scope, composer)).toEqual(["Env", "Project", "Thread", "Draft"]);
    expect(ids({ environmentId: "env", projectId: "p", threadId: null }, null)).toEqual([
      "Env",
      "Project",
    ]);
    expect(ids(scope, { canEdit: false })).toEqual(["Env", "Project", "Thread"]);
  });

  it("advances a native draft's revision only when its text changes", () => {
    const revision = draftRevision();
    expect([revision("a"), revision("a"), revision("ab"), revision("ab"), revision("a")]).toEqual([
      0, 0, 1, 1, 2,
    ]);
  });
});
