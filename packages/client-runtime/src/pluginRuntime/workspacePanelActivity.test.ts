import { describe, expect, it } from "@rstest/core";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { workspacePanelHandlers, workspacePanelMount } from "./workspacePanel.ts";
import { createWorkspaceActivityReader, workspaceActivityRead } from "./workspacePanelActivity.ts";
import { WORKSPACE_RESOURCE_TEXT_LIMIT } from "./workspacePanelProtocol.ts";

const scope = { environmentId: "env", projectId: "p", threadId: "t" };
const diff = { kind: "diff", environmentId: "env", threadId: "t", itemId: "change" } as const;
const command = { kind: "command", environmentId: "env", threadId: "t", itemId: "run" } as const;
const change = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "change",
    type: "file_change",
    status: "completed",
    fileName: "src/a.ts",
    diffStr: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n",
    additions: 1,
    deletions: 1,
    ...overrides,
  }) as never;
const execution = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "run",
    type: "command_execution",
    status: "completed",
    input: "pnpm test",
    output: "3 passed",
    ...overrides,
  }) as never;

describe("workspace panel activity", () => {
  it("gives the diff viewer only the fields web's change renderer reads", () => {
    expect(workspaceActivityRead(diff, change())).toEqual({
      ok: true,
      kind: "diff",
      change: {
        fileName: "src/a.ts",
        status: "completed",
        diffStr: "@@ -1 +1 @@\n-export const a = 1;\n+export const a = 2;\n",
      },
    });
  });

  it("refuses a recorded change too large for one message rather than cutting it short", () => {
    const half = "x".repeat(WORKSPACE_RESOURCE_TEXT_LIMIT / 2 + 1);
    expect(workspaceActivityRead(diff, change({ oldStr: half, newStr: half }))).toEqual({
      ok: false,
      code: "too-large",
    });
  });

  it("keeps a long command's start and marks the rest missing", () => {
    expect(workspaceActivityRead(command, execution())).toEqual({
      ok: true,
      kind: "command",
      input: "pnpm test",
      output: "3 passed",
      truncated: false,
    });
    const long = workspaceActivityRead(
      command,
      execution({ output: "y".repeat(WORKSPACE_RESOURCE_TEXT_LIMIT) }),
    );
    expect(long).toMatchObject({ ok: true, kind: "command", truncated: true });
    if (long.ok && long.kind === "command")
      expect(long.input.length + long.output.length).toBe(WORKSPACE_RESOURCE_TEXT_LIMIT);
  });

  it("never shows another item, a different kind or output the server withheld", () => {
    const unavailable = { ok: false, code: "unavailable" };
    expect(workspaceActivityRead(diff, null)).toEqual(unavailable);
    expect(workspaceActivityRead(diff, change({ id: "other" }))).toEqual(unavailable);
    expect(workspaceActivityRead(diff, execution({ id: "change" }))).toEqual(unavailable);
    expect(workspaceActivityRead(command, change({ id: "run" }))).toEqual(unavailable);
    expect(workspaceActivityRead(command, execution({ output: undefined }))).toEqual(unavailable);
  });

  it("reads through the client's live turn item query, only for the panel's own threads", async () => {
    const registry = AtomRegistry.make();
    const asked: unknown[] = [];
    const items = { change: change(), run: execution() } as Record<string, never>;
    const reader = createWorkspaceActivityReader({
      registry,
      turnItem: (target) => {
        asked.push(target);
        return Atom.make(AsyncResult.success({ item: items[target.input.itemId] ?? null }));
      },
    });
    const mount = workspacePanelMount({
      contributionId: "t3/follow/pane",
      release: { pluginId: "t3/follow", releaseId: "1" },
      activity: {
        scope,
        status: "live",
        sequence: 1,
        actors: [],
        entries: [],
        truncated: false,
      },
      canReadFiles: false,
      attach: null,
    })!;
    const handlers = workspacePanelHandlers({
      mount,
      access: () => ({ sourceThreadIds: ["t"], canReadFiles: false }),
      open: () => false,
      readFile: async () => null,
      readActivity: reader,
    });
    const read = (resource: unknown) =>
      handlers["workspace.readResource"]!({ resource } as never, new AbortController().signal);

    expect(await read(command)).toEqual({
      ok: true,
      kind: "command",
      input: "pnpm test",
      output: "3 passed",
      truncated: false,
    });
    // Reading activity needs no file access; the turn item query carries its own checks.
    expect(await read(diff)).toMatchObject({ ok: true, kind: "diff" });
    expect(asked).toEqual([
      { environmentId: "env", input: { threadId: "t", itemId: "run", revision: "live" } },
      { environmentId: "env", input: { threadId: "t", itemId: "change", revision: "live" } },
    ]);
    // A thread the panel does not follow is refused before the client reads anything.
    expect(await read({ ...diff, threadId: "elsewhere" })).toEqual({
      ok: false,
      code: "forbidden",
    });
    expect(asked).toHaveLength(2);

    const withoutReader = workspacePanelHandlers({
      mount,
      access: () => ({ sourceThreadIds: ["t"], canReadFiles: false }),
      open: () => false,
      readFile: async () => null,
    });
    expect(
      await withoutReader["workspace.readResource"]!(
        { resource: command } as never,
        new AbortController().signal,
      ),
    ).toEqual({ ok: false, code: "unavailable" });
  });
});
