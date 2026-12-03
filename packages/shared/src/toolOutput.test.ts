import { describe, expect, it } from "vite-plus/test";

import {
  activityTargetsFromToolItem,
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  MAX_TOOL_OUTPUT_IMAGES,
  mcpToolResultOutput,
  SEND_TO_USER_MAX_LENGTH,
  sentMessageFromToolItem,
  toolOutputImages,
  toolOutputIndicatesFailure,
  type ToolActivityTarget,
} from "./toolOutput.ts";

describe("compactDynamicToolOutput", () => {
  it("preserves only resolved native destinations through result recovery and repeated compaction", () => {
    const cases: Array<{ toolName: string; output: unknown; target: ToolActivityTarget }> = [
      {
        toolName: "t3-code.preview_open",
        output: { tabId: "resolved-tab", visibleText: "Private page" },
        target: { kind: "preview", tabId: "resolved-tab" },
      },
      {
        toolName: "mcp__t3-code__device_open",
        output: {
          device: { hostId: "host-1", id: "booted-device", platform: "ios", name: "Phone" },
          agentDevice: { command: "/private/launcher", session: "Private session" },
        },
        target: {
          kind: "device",
          hostId: "host-1",
          deviceId: "booted-device",
          platform: "ios",
          name: "Phone",
        },
      },
      {
        toolName: "t3-code.pull_request_read",
        output: {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
          body: "Private review",
        },
        target: {
          kind: "pull-request",
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        },
      },
    ];
    for (const { toolName, output, target } of cases) {
      for (const envelope of [
        output,
        { structuredContent: output, content: [{ type: "image", data: "Private pixels" }] },
        [{ type: "text", text: JSON.stringify(output) }],
      ]) {
        const compact = compactT3McpToolOutput(toolName, envelope);
        expect(compact).toEqual({ activityTargets: [target] });
        expect(compactDynamicToolOutput(compact, toolName)).toEqual(compact);
        expect(
          activityTargetsFromToolItem(
            { toolName, input: {}, output: compact },
            { environmentId: "local", threadId: "caller" },
          ),
        ).toEqual([target]);
        expect(JSON.stringify(compact)).not.toContain("Private");
      }
    }
  });

  it("accepts explicit preview presentation identity, never evaluated values or unknown tools", () => {
    const target = { kind: "preview", tabId: "broker-resolved" };
    const output = {
      activityTargets: [{ ...target, environmentId: "spoofed", threadId: "spoofed" }],
      value: { tabId: "page-script", body: "Private page" },
    };
    expect(compactDynamicToolOutput(output, "preview_evaluate")).toEqual({
      activityTargets: [target],
    });
    expect(compactDynamicToolOutput({ tabId: "page-script" }, "preview_evaluate")).toBeUndefined();
    expect(compactDynamicToolOutput(output.value, "preview_evaluate")).toBeUndefined();
    expect(compactDynamicToolOutput(output, "other.preview_evaluate")).toBeUndefined();
    expect(compactDynamicToolOutput(output, "device_open")).toBeUndefined();
    expect(compactDynamicToolOutput(output)).toBeUndefined();
  });

  it("drops failed, malformed, and credential-bearing activity destinations", () => {
    const pullRequest = {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    };
    for (const invalid of [
      { ...pullRequest, number: 0 },
      { ...pullRequest, number: 1.5 },
      { ...pullRequest, url: "https://user:password@github.com/acme/app/pull/42" },
      { ...pullRequest, url: "javascript:alert(1)" },
      { ...pullRequest, repository: "x".repeat(1025) },
    ]) {
      expect(compactDynamicToolOutput(invalid, "pull_request_read")).toBeUndefined();
    }
    expect(
      compactDynamicToolOutput(
        { isError: true, structuredContent: pullRequest },
        "pull_request_read",
      ),
    ).toEqual({ isError: true });
    expect(
      activityTargetsFromToolItem({
        toolName: "pull_request_read",
        status: "failed",
        output: pullRequest,
      }),
    ).toEqual([]);
    for (const tabId of ["", "\0tab", "x".repeat(257)]) {
      expect(compactDynamicToolOutput({ tabId }, "preview_open")).toBeUndefined();
    }
  });

  it("bounds destination count and bytes without displacing existing compact summary evidence", () => {
    const pullRequests = Array.from({ length: 100 }, (_, index) => ({
      host: "github.com",
      repository: "acme/app",
      number: index + 1,
      url: `https://github.com/acme/app/pull/${index + 1}`,
      body: "Private body",
    }));
    const compact = compactDynamicToolOutput({ pullRequests }, "list_thread_pull_requests");
    expect(compact?.activityTargets).toHaveLength(16);
    const oversized = compactDynamicToolOutput(
      {
        linkedCount: 100,
        activityTargets: pullRequests.slice(0, 16).map((target) => ({
          ...target,
          kind: "pull-request",
          url: `${target.url}?${"x".repeat(3900)}`,
        })),
      },
      "list_thread_pull_requests",
    );
    expect(oversized).toMatchObject({ linkedCount: 100 });
    expect(oversized?.activityTargets?.length).toBeGreaterThan(0);
    expect(oversized?.activityTargets?.length).toBeLessThan(16);
    expect(new TextEncoder().encode(JSON.stringify(oversized)).byteLength).toBeLessThanOrEqual(
      8192,
    );
    expect(
      compactDynamicToolOutput(
        { activityTargets: Array.from({ length: 17 }, () => ({ kind: "preview", tabId: "tab" })) },
        "preview_act",
      ),
    ).toBeUndefined();
  });

  it("keeps guide outcome counts without presenting a rejected requested PR as resolved", () => {
    const identity = {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    };
    const compact = compactDynamicToolOutput(
      {
        guides: [
          {
            ...identity,
            number: 999,
            url: "https://github.com/acme/app/pull/999",
            outcome: "failed",
          },
          { ...identity, outcome: "started" },
          { ...identity, outcome: "running" },
        ],
      },
      "write_pull_request_guides",
    );
    expect(compact).toEqual({
      activityTargets: [{ kind: "pull-request", ...identity }],
      guides: [{ outcome: "failed" }, { outcome: "started" }, { outcome: "running" }],
    });
  });

  it("retains only bounded PR request selectors and degrades foreign or unknown scope to a URL", () => {
    const source = { environmentId: "local", threadId: "caller" };
    const identity = {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    };
    const toolName = "pull_request_read";
    const target = { kind: "pull-request", ...identity };
    for (const input of [{}, source, JSON.stringify(source)]) {
      expect(activityTargetsFromToolItem({ toolName, input, output: identity }, source)).toEqual([
        target,
      ]);
    }
    for (const input of [
      { environmentId: "remote" },
      { threadId: "another-project-thread" },
      { environmentId: "self" },
      undefined,
      "not JSON",
      { summary: "a summarized request", truncated: true },
      JSON.stringify({ environmentId: "remote", body: "x".repeat(20_000) }),
    ]) {
      expect(activityTargetsFromToolItem({ toolName, input, output: identity }, source)).toEqual([
        { kind: "url", url: identity.url },
      ]);
    }
    const compact = compactT3McpToolOutput(toolName, identity, {
      environmentId: "remote",
      threadId: "remote-thread",
      body: "Private request body",
    });
    expect(compact).toEqual({
      activityTargets: [target],
      activityRequestScope: { environmentId: "remote", threadId: "remote-thread" },
    });
    const summarizedInput = { summary: "bounded request", truncated: true };
    expect(compactDynamicToolOutput(compact, toolName, summarizedInput)).toEqual(compact);
    expect(
      activityTargetsFromToolItem({ toolName, input: summarizedInput, output: compact }, source),
    ).toEqual([{ kind: "url", url: identity.url }]);
    expect(JSON.stringify(compact)).not.toContain("Private");
  });

  it("extracts IDs through the MCP result envelopes used by T3 summaries", () => {
    const metadata = { threadId: "thread-1", messageId: "message-1" };
    const json = JSON.stringify({ ...metadata, response: "Private response body" });
    for (const value of [
      { ...metadata, response: "Private response body" },
      { structuredContent: JSON.parse(json), content: "Ignored alternative body" },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
    ]) {
      expect(compactDynamicToolOutput(value)).toEqual(metadata);
    }
  });

  it("keeps a send_to_user message up to its limit, even in 3-byte characters", () => {
    const longest = "界".repeat(SEND_TO_USER_MAX_LENGTH);
    for (const sentMessage of ["Draft:\n\n> Hi Sam,", longest]) {
      const json = JSON.stringify({ sentMessage, message: "Shown to the user." });
      expect(compactDynamicToolOutput([{ type: "text", text: json }])).toEqual({ sentMessage });
    }
    expect(compactDynamicToolOutput({ sentMessage: `${longest}界` })).toBeUndefined();
    // OpenCode 2 Code Mode reports a script's nested send_to_user call as one `execute` item.
    const output = JSON.stringify({ sentMessage: "Draft", message: "Shown to the user." });
    expect(sentMessageFromToolItem({ toolName: "execute", output })).toBe("Draft");
    expect(compactT3McpToolOutput("t3-code.send_to_user", output)).toEqual({
      sentMessage: "Draft",
    });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", {
        structuredContent: { id: "thread-rec-1", path: "/tmp/rec.webm" },
      }),
    ).toEqual({ id: "thread-rec-1" });
    expect(
      compactT3McpToolOutput("t3-code.preview_recording_stop", { isError: true, id: "ignored" }),
    ).toEqual({ isError: true });
    expect(compactT3McpToolOutput("other.send_to_user", output)).toBeUndefined();
  });

  it("keeps nested thread identity and scalar task IDs without result bodies", () => {
    const output = {
      thread: { threadId: "thread-1", messages: ["Private message"] },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      status: "failed",
      summary: "A child failed; the tool itself succeeded.",
      unlinked: [{ repository: "acme/app", state: "merged", numbers: [1] }],
      unlinkedCount: 1,
      linkedCount: 2,
    };
    expect(compactDynamicToolOutput(output)).toEqual({
      thread: { threadId: "thread-1" },
      taskId: "task-1",
      scheduledTaskId: "scheduled-1",
      linkedCount: 2,
      unlinkedCount: 1,
    });
    expect(output.thread.messages).toEqual(["Private message"]);
  });

  it("keeps explicit envelope failure while dropping error text and arbitrary output", () => {
    for (const failure of [
      { isError: true },
      { is_error: true },
      { _tag: "OrchestratorMcpFailure" },
      { error: { message: "Private error" } },
    ]) {
      expect(
        compactDynamicToolOutput({
          ...failure,
          structuredContent: { threadId: "thread-1", error: "Private details" },
        }),
      ).toEqual({ isError: true, threadId: "thread-1" });
    }
    expect(compactDynamicToolOutput("Private plain text")).toBeUndefined();
    expect(compactDynamicToolOutput({ result: { body: "Private result" } })).toBeUndefined();
  });

  it("uses the first result data but combines explicit failure flags across content blocks", () => {
    expect(
      compactDynamicToolOutput([
        { text: JSON.stringify({ threadId: "first" }) },
        { text: JSON.stringify({ threadId: "second", isError: true, error: "Private error" }) },
      ]),
    ).toEqual({ threadId: "first", isError: true });
    expect(
      compactDynamicToolOutput([{ text: "{}" }, { text: JSON.stringify({ threadId: "second" }) }]),
    ).toBeUndefined();
  });

  it("keeps complete thread creation batches and rollback markers without row bodies", () => {
    expect(
      compactDynamicToolOutput({
        threads: [
          { threadId: "created", status: "running", messages: ["Private message"] },
          { threadId: "reverted", status: "rolled_back", error: "Private error" },
          { status: "rolled_back" },
        ],
      }),
    ).toEqual({
      threads: [
        { threadId: "created" },
        { threadId: "reverted", status: "rolled_back" },
        { status: "rolled_back" },
      ],
    });
    expect(compactDynamicToolOutput({ threadId: "reverted", status: "rolled_back" })).toEqual({
      threadId: "reverted",
      status: "rolled_back",
    });
    expect(compactDynamicToolOutput({ threads: [] })).toEqual({ threads: [] });
  });

  it("omits incomplete or oversized creation evidence instead of returning a partial count", () => {
    for (const threads of [
      [{ threadId: "known" }, { title: "No confirmed ID" }],
      Array.from({ length: 101 }, (_, index) => ({ threadId: `thread-${index}` })),
      Array.from({ length: 100 }, (_, index) => ({ threadId: `${index}`.padEnd(256, "x") })),
      [{ threadId: "x".repeat(257) }],
    ]) {
      expect(
        compactDynamicToolOutput({
          threadId: "must-not-be-counted-as-one",
          status: "rolled_back",
          taskId: "task-1",
          threads,
        }),
      ).toEqual({ taskId: "task-1" });
    }
    const normalBatch = {
      threads: Array.from({ length: 100 }, (_, index) => ({
        threadId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      })),
    };
    expect(compactDynamicToolOutput(normalBatch)).toEqual(normalBatch);
    expect(
      new TextEncoder().encode(JSON.stringify(compactDynamicToolOutput(normalBatch))).byteLength,
    ).toBeLessThanOrEqual(8_192);
  });

  it("bounds parsing and envelope scanning while preserving an outer failure marker", () => {
    const oversizedJson = JSON.stringify({ threadId: "hidden", body: "😄".repeat(5_000) });
    for (const content of [
      "x".repeat(1_000_000),
      oversizedJson,
      Array.from({ length: 33 }, () => ({ text: JSON.stringify({ threadId: "hidden" }) })),
      { content: { content: { content: { content: { threadId: "too-deep" } } } } },
    ]) {
      expect(compactDynamicToolOutput({ isError: true, content })).toEqual({ isError: true });
    }
    expect(compactDynamicToolOutput({ threadId: "known", body: "x".repeat(1_000_000) })).toEqual({
      threadId: "known",
    });
  });

  it("keeps pull request summary outcomes without private details", () => {
    expect(
      compactDynamicToolOutput({
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        created: false,
        state: "merged",
      }),
    ).toEqual({ created: false, state: "merged" });
    expect(
      compactDynamicToolOutput({
        guides: [
          { number: 1, outcome: "started", detail: null },
          { number: 2, outcome: "failed", detail: "Private error" },
        ],
        checks: [{ name: "external", rerun: false, detail: "Private refusal" }],
      }),
    ).toEqual({
      guides: [{ outcome: "started" }, { outcome: "failed" }],
      checks: [{ rerun: false }],
    });
    expect(
      compactDynamicToolOutput({
        state: "draft",
        guides: [{ outcome: "started" }, { outcome: "unknown" }],
        checks: [{ rerun: true }, { name: "missing-rerun" }],
      }),
    ).toBeUndefined();
  });
});

describe("toolOutputIndicatesFailure", () => {
  it("preserves the command failure phrases across shells without copying the output", () => {
    for (const text of [
      "FILE NOT FOUND",
      "No files found",
      "ENOENT",
      "No such file or directory",
      "CommandNotFoundException",
      "command not found",
      "Cannot find path 'a' because it does not exist",
      "The term 'example' is not recognized",
      "is not recognized as the name of a cmdlet",
      "A parameter cannot be found that matches parameter name",
      "<exited with exit code 2>",
      "Exited with exit code 1",
      "exit code: 127",
      "clean exit first, then ExIt CoDe: 3",
    ])
      expect(toolOutputIndicatesFailure(text)).toBe(true);
  });

  it("does not mark successful exit codes or incomplete failure phrases", () => {
    for (const text of [
      "Done",
      "exit code: 0",
      "Exited with exit code 0",
      "cannot find path",
      "is not recognized",
      "exit",
      "not found",
      "the path cannot be found",
    ]) {
      expect(toolOutputIndicatesFailure(text)).toBe(false);
    }
  });
});

describe("toolOutputImages", () => {
  const mcpImage = { type: "image", data: "AAAA", mimeType: "image/png" };
  const claudeImage = {
    type: "image",
    source: { type: "base64", media_type: "image/JPEG", data: "BBBB" },
  };
  const text = { type: "text", text: "{}" };

  it("finds images in each place providers store them, in order", () => {
    expect(toolOutputImages({ content: [text, claudeImage, mcpImage] })).toEqual([
      { mimeType: "image/jpeg", data: "BBBB" },
      { mimeType: "image/png", data: "AAAA" },
    ]);
    expect(toolOutputImages([mcpImage])).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(toolOutputImages(mcpImage)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    const structuredContent = { screenshot: { mimeType: "image/png", width: 728, height: 354 } };
    const content = [text, mcpImage];
    const output = mcpToolResultOutput({ content, structuredContent });
    expect(toolOutputImages(output)).toEqual([{ mimeType: "image/png", data: "AAAA" }]);
    expect(output).toEqual({ content, structuredContent });
    expect(mcpToolResultOutput({ content: [text], structuredContent })).toBe(structuredContent);
    expect(mcpToolResultOutput({ content })).toBe(content);
    expect(mcpToolResultOutput({ content: [text], structuredContent: {} })).toEqual([text]);
    expect(mcpToolResultOutput({ content: [text], structuredContent: [] })).toEqual([text]);
  });

  it("skips types the server must not serve inline", () => {
    expect(
      toolOutputImages([
        { ...mcpImage, mimeType: "image/svg+xml" },
        { ...mcpImage, mimeType: "text/html" },
        { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
      ]),
    ).toEqual([]);
  });

  it("stops after the first few images", () => {
    const images = toolOutputImages(Array.from({ length: 10_000 }, () => mcpImage));
    expect(images).toHaveLength(MAX_TOOL_OUTPUT_IMAGES);
  });
});
