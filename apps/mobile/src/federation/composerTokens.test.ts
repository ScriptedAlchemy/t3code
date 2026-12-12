import {
  ComposerContextId,
  EnvironmentId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type PluginContextRecord,
} from "@t3tools/contracts";
import type { NativePluginScope } from "@t3tools/plugin-api/native-release";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  composerContextEditorTokens,
  composerContextSendBlockReason,
  composerMentionPath,
  serializeComposerMessageForServer,
} from "../lib/composerContext";
import type { ComposerDraft } from "../state/use-composer-drafts";
import {
  createNativeComposerTokenInserterFor,
  type NativeComposerHost,
} from "./composerTokensCore";

const atoms = new Map<string, unknown>();
const subscriptions = new Map<string, Set<() => void>>();
const insertCalls: Array<Parameters<NativeComposerHost["insertDraftContext"]>> = [];
const insertOutcomes: Array<() => boolean> = [];
let currentDraft: ComposerDraft = { text: "", attachments: [] };

const subscribeKey = (key: string, listener: () => void) => {
  const listeners = subscriptions.get(key) ?? new Set();
  subscriptions.set(key, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const host: NativeComposerHost = {
  newContextId: () => "native-token-1",
  thread: (scope) =>
    (atoms.get(`thread:${scope.environmentId}:${scope.threadId}`) ?? null) as ReturnType<
      NativeComposerHost["thread"]
    >,
  project: (scope) =>
    (atoms.get(`project:${scope.environmentId}:${scope.projectId}`) ?? null) as ReturnType<
      NativeComposerHost["project"]
    >,
  subscribeThread: (scope, listener) =>
    subscribeKey(`thread:${scope.environmentId}:${scope.threadId}`, listener),
  subscribeProject: (scope, listener) =>
    subscribeKey(`project:${scope.environmentId}:${scope.projectId}`, listener),
  draftRevision: (draftKey) =>
    (atoms.get("drafts") as Record<string, unknown> | undefined)?.[draftKey],
  subscribeDrafts: (listener) => subscribeKey("drafts", listener),
  draftsLoaded: () => atoms.get("drafts-loaded") === true,
  subscribeDraftsLoaded: (listener) => subscribeKey("drafts-loaded", listener),
  ensureDraftsLoaded: () => {},
  getDraftSnapshot: () => ({ ...currentDraft }),
  insertDraftContext: (...args) => {
    insertCalls.push(args);
    return insertOutcomes.shift()?.() ?? true;
  },
};

const createNativeComposerTokenInserter = (selectedScope: NativePluginScope) =>
  createNativeComposerTokenInserterFor(host, selectedScope);

const scope = {
  environmentId: EnvironmentId.make("environment-a"),
  projectId: ProjectId.make("project-a"),
  threadId: ThreadId.make("thread-a"),
};
const threadKey = `thread:${scope.environmentId}:${scope.threadId}`;
const projectKey = `project:${scope.environmentId}:${scope.projectId}`;
const draftKey = `${scope.environmentId}:${scope.threadId}`;

function replaceAtom(key: string, value: unknown) {
  atoms.set(key, value);
  for (const listener of subscriptions.get(key) ?? []) listener();
}

function fixture(
  selectedScope: NativePluginScope = scope,
  initial?: ComposerDraft,
  hydration: "ready" | "pending" = "ready",
) {
  atoms.clear();
  subscriptions.clear();
  insertCalls.length = 0;
  insertOutcomes.length = 0;
  const thread = {
    environmentId: scope.environmentId,
    id: scope.threadId,
    projectId: scope.projectId,
    worktreePath: "/repo/worktree",
    archivedAt: null,
    deletedAt: null,
    hasPendingUserInput: false,
  };
  const project = {
    environmentId: scope.environmentId,
    id: scope.projectId,
    workspaceRoot: "/repo",
    archivedAt: null,
  };
  if (hydration === "ready") {
    atoms.set(threadKey, thread);
    atoms.set(projectKey, project);
  }
  atoms.set("drafts-loaded", hydration === "ready");
  let draft: ComposerDraft = initial ?? { text: "Keep this draft", attachments: [] };
  currentDraft = draft;
  atoms.set("drafts", { [draftKey]: draft });
  const controller = createNativeComposerTokenInserter(selectedScope);
  return {
    controller,
    thread,
    project,
    replaceDraft: (next: ComposerDraft) => {
      draft = next;
      currentDraft = next;
      replaceAtom("drafts", { [draftKey]: draft });
    },
    readDraft: () => draft,
    [Symbol.dispose]: controller.dispose,
  };
}

describe("native composer semantic tokens", () => {
  it.each([
    ["draft", "thread", "project"],
    ["thread", "project", "draft"],
    ["project", "draft", "thread"],
  ] as const)("binds a cold-restored page after %s, %s and %s hydrate", (...order) => {
    using host = fixture(scope, { text: "", attachments: [] }, "pending");
    const availability: boolean[] = [];
    host.controller.subscribe(() => availability.push(host.controller.getSnapshot()));
    expect(host.controller.canInsert).toBe(false);
    for (const source of order) {
      expect(host.controller.insert({ kind: "text", text: "Too early" })).toBe(false);
      if (source === "thread") replaceAtom(threadKey, host.thread);
      if (source === "project") replaceAtom(projectKey, host.project);
      if (source === "draft") {
        host.replaceDraft({ text: "Restored native draft", attachments: [] });
        replaceAtom("drafts-loaded", true);
      }
    }
    expect(host.controller.canInsert).toBe(true);
    expect(host.controller.insert({ kind: "text", text: "Restored insertion" })).toBe(true);
    expect(insertCalls).toEqual([
      [
        draftKey,
        { text: "Restored insertion", context: { version: 1, records: [] } },
        { text: "Restored native draft", start: 21, end: 21 },
      ],
    ]);
    const original = host.readDraft();
    host.replaceDraft({ ...original, text: "Edited after restoration" });
    host.replaceDraft(original);
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "Stale insertion" })).toBe(false);
    expect(availability).toEqual([true, false]);
  });

  it("does not capture a known invalid scope while waiting for cold hydration", () => {
    using host = fixture(scope, undefined, "pending");
    replaceAtom(threadKey, { ...host.thread, projectId: "another-project" });
    replaceAtom(projectKey, host.project);
    replaceAtom(threadKey, host.thread);
    replaceAtom("drafts-loaded", true);
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "Wrong project" })).toBe(false);
    expect(insertCalls).toEqual([]);
  });

  it("releases pending hydration subscriptions when a restored page is closed", () => {
    using host = fixture(scope, undefined, "pending");
    const availability = vi.fn();
    host.controller.subscribe(availability);
    host.controller.dispose();
    replaceAtom(threadKey, host.thread);
    replaceAtom(projectKey, host.project);
    replaceAtom("drafts-loaded", true);
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "Closed page" })).toBe(false);
    expect(availability).not.toHaveBeenCalled();
    expect([...subscriptions.values()].every((listeners) => listeners.size === 0)).toBe(true);
  });

  it("appends text through the host context merger without replacing the retained draft", () => {
    using host = fixture();
    expect(host.controller.canInsert).toBe(true);
    expect(host.controller.insert({ kind: "text", text: "Proposed next step" })).toBe(true);
    expect(insertCalls).toEqual([
      [
        draftKey,
        { text: "Proposed next step", context: { version: 1, records: [] } },
        { text: "Keep this draft", start: 15, end: 15 },
      ],
    ]);
  });

  it("uses the native editor's semantic mention and serialization for a workspace file", () => {
    using host = fixture();
    expect(host.controller.insert({ kind: "file", path: "src\\a [draft] (one).ts" })).toBe(true);
    const content = insertCalls[0]![1];
    const [record] = content.context.records;
    expect(record).toEqual({
      version: 1,
      kind: "mention",
      contextId: "native-token-1",
      label: "src/a draft (one).ts",
      path: "src/a [draft] (one).ts",
    });
    expect(composerMentionPath(content.text, content.context)).toBe("src/a [draft] (one).ts");
    expect(composerContextEditorTokens(content.text, [], new Set())).toMatchObject([
      { type: "context", kind: "mention", contextId: "native-token-1" },
    ]);
    expect(serializeComposerMessageForServer(content.text, content.context)).toEqual(content);
  });

  it("leaves required plugin context on the native fail-closed send path", () => {
    const record: PluginContextRecord = {
      version: 1,
      kind: "plugin",
      contextId: ComposerContextId.make("required-context"),
      label: "Required build result",
      pluginId: "example/context",
      codecId: "result",
      schemaVersion: 1,
      required: true,
      scope,
      scopePolicy: "block",
      sources: [],
      payload: { result: "pending" },
    };
    const context = { version: 1 as const, records: [record] };
    const text = `${formatComposerContextReference(record)} Keep this draft`;
    using host = fixture(scope, { text, attachments: [], context });
    expect(host.controller.insert({ kind: "text", text: "Additional note" })).toBe(true);
    const [, content, target] = insertCalls[0]!;
    expect(target).toEqual({ text, start: text.length, end: text.length });
    expect(content.context.records).toEqual([]);
    expect(host.readDraft().context).toBe(context);
    expect(composerContextSendBlockReason(context, `${text} ${content.text}`)).toMatch(
      /required context extension is unavailable/i,
    );
  });

  it.each([
    "/etc/passwd",
    "../secret",
    "src/../../secret",
    "C:\\secret",
    "\\\\host\\share",
    "src\\..\\secret",
    "file:///secret",
    "~/secret",
    "src//file.ts",
    "src/./file.ts",
    "src/file\n.ts",
    "src/\0file.ts",
    " src/file.ts",
    "src/file.ts ",
    "",
  ])("refuses an invalid workspace path: %j", (path) => {
    using host = fixture();
    expect(host.controller.insert({ kind: "file", path })).toBe(false);
    expect(insertCalls).toEqual([]);
  });

  it.each([
    {},
    { environmentId: scope.environmentId },
    { environmentId: scope.environmentId, threadId: scope.threadId },
    { ...scope, environmentId: "other-environment" },
    { ...scope, projectId: "other-project" },
    { ...scope, threadId: "other-thread" },
  ])("requires an existing complete selected thread scope: %j", (selectedScope) => {
    using host = fixture(selectedScope);
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "wrong draft" })).toBe(false);
    expect(insertCalls).toEqual([]);
  });

  it.each(["project", "worktree", "removed", "question", "project-root"])(
    "revokes a page's captured target after its %s changes",
    (change) => {
      using host = fixture();
      switch (change) {
        case "project":
          replaceAtom(threadKey, { ...host.thread, projectId: "other-project" });
          break;
        case "worktree":
          replaceAtom(threadKey, { ...host.thread, worktreePath: "/other-worktree" });
          break;
        case "removed":
          replaceAtom(threadKey, null);
          break;
        case "question":
          replaceAtom(threadKey, { ...host.thread, hasPendingUserInput: true });
          break;
        case "project-root":
          replaceAtom(projectKey, { ...host.project, workspaceRoot: "/other-repo" });
          break;
      }
      expect(host.controller.canInsert).toBe(false);
      expect(host.controller.insert({ kind: "file", path: "src/main.ts" })).toBe(false);
      expect(insertCalls).toEqual([]);
    },
  );

  it.each(["text", "attachments", "context", "mode"])(
    "rejects a stale page after the host changes draft %s",
    (change) => {
      using host = fixture();
      const draft = host.readDraft();
      host.replaceDraft({
        ...draft,
        ...(change === "text" ? { text: "New user text" } : {}),
        ...(change === "attachments" ? { attachments: [] } : {}),
        ...(change === "context" ? { context: { version: 1 as const, records: [] } } : {}),
        ...(change === "mode" ? { runtimeMode: "approval-required" as const } : {}),
      });
      expect(host.controller.canInsert).toBe(false);
      expect(host.controller.insert({ kind: "text", text: "stale completion" })).toBe(false);
      expect(insertCalls).toEqual([]);
    },
  );

  it("does not revive a stale page when the original draft object is restored", () => {
    using host = fixture();
    const original = host.readDraft();
    host.replaceDraft({ ...original, text: "Edited temporarily" });
    host.replaceDraft(original);
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "stale completion" })).toBe(false);
    expect(insertCalls).toEqual([]);
  });

  it("does not revive a stale page when its thread binding is restored", () => {
    using host = fixture();
    replaceAtom(threadKey, null);
    replaceAtom(threadKey, host.thread);
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "stale completion" })).toBe(false);
    expect(insertCalls).toEqual([]);
  });

  it("allows independent draft revisions and releases native subscriptions on dispose", () => {
    using host = fixture();
    replaceAtom("drafts", {
      [draftKey]: host.readDraft(),
      "other-environment:other-thread": { text: "Another draft", attachments: [] },
    });
    expect(host.controller.canInsert).toBe(true);
    host.controller.dispose();
    expect([...subscriptions.values()].every((listeners) => listeners.size === 0)).toBe(true);
  });

  it("advances its expected draft only after a successful native insertion and revokes on dispose", () => {
    using host = fixture();
    insertOutcomes.push(() => {
      host.replaceDraft({ ...host.readDraft(), text: "Keep this draft Added " });
      return true;
    });
    expect(host.controller.insert({ kind: "text", text: "Added" })).toBe(true);
    expect(host.controller.canInsert).toBe(true);
    insertOutcomes.push(() => false);
    expect(host.controller.insert({ kind: "text", text: "Host refused" })).toBe(false);
    expect(host.controller.canInsert).toBe(true);
    host.controller.dispose();
    expect(host.controller.canInsert).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "after unmount" })).toBe(false);
    expect(insertCalls).toHaveLength(2);
  });

  it("enforces token and resulting draft limits before touching host state", () => {
    using host = fixture(scope, {
      text: "a".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - 1),
      attachments: [],
    });
    expect(host.controller.insert({ kind: "text", text: "more" })).toBe(false);
    expect(host.controller.insert({ kind: "text", text: "a".repeat(8193) })).toBe(false);
    expect(host.controller.insert({ kind: "file", path: "a".repeat(2049) })).toBe(false);
    const extraField = {
      kind: "text" as const,
      text: "x",
      payload: { nativeCommand: "arbitrary" },
    };
    expect(host.controller.insert(extraField)).toBe(false);
    expect(insertCalls).toEqual([]);
  });
});
