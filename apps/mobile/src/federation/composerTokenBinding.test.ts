// oxlint-disable t3code/no-mock-soup-in-tests -- The projected stores and Expo Crypto need the native runtime; the real inserter runs against atoms in the app registry.
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { NativePluginScope } from "@t3tools/plugin-api/native-release";
import type * as Atom from "effect/reactivity/Atom";
import { expect, it, rs } from "@rstest/core";

rs.mock("../lib/uuid", () => ({ uuidv4: () => "native-token" }));
rs.mock("../state/threads", () => {
  const { Atom } = effectReactivity;
  const shells = new Map<string, Atom.Writable<unknown>>();
  return {
    environmentThreadShells: {
      threadShellAtom: (ref: { environmentId: string; threadId: string }) => {
        const key = `${ref.environmentId}:${ref.threadId}`;
        const shell = shells.get(key) ?? Atom.make<unknown>(null).pipe(Atom.keepAlive);
        shells.set(key, shell);
        return shell;
      },
    },
  };
});
rs.mock("../state/projects", () => {
  const { Atom } = effectReactivity;
  const projects = new Map<string, Atom.Writable<unknown>>();
  return {
    environmentProjects: {
      projectAtom: (ref: { environmentId: string; projectId: string }) => {
        const key = `${ref.environmentId}:${ref.projectId}`;
        const project = projects.get(key) ?? Atom.make<unknown>(null).pipe(Atom.keepAlive);
        projects.set(key, project);
        return project;
      },
    },
  };
});
rs.mock("../state/use-composer-drafts", () => {
  const { Atom } = effectReactivity;
  return {
    composerDraftsAtom: Atom.make({}).pipe(Atom.keepAlive),
    composerDraftsLoadedAtom: Atom.make(true).pipe(Atom.keepAlive),
    ensureComposerDraftsLoaded: rs.fn(),
    getComposerDraftSnapshot: rs.fn(),
    insertComposerDraftContext: rs.fn(),
  };
});

import { appAtomRegistry } from "../state/atom-registry";
import { environmentProjects } from "../state/projects";
import { environmentThreadShells } from "../state/threads";
import { getComposerDraftSnapshot, insertComposerDraftContext } from "../state/use-composer-drafts";
import { createNativeComposerTokenInserter } from "./composerTokens";
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };

const scope = {
  environmentId: EnvironmentId.make("environment-a"),
  projectId: ProjectId.make("project-a"),
  threadId: ThreadId.make("thread-a"),
};
const otherProjectId = ProjectId.make("project-b");
const thread = {
  environmentId: scope.environmentId,
  id: scope.threadId,
  projectId: scope.projectId,
  worktreePath: "/repo/worktree",
  archivedAt: null as string | null,
  deletedAt: null as string | null,
  hasPendingUserInput: false,
};
const project = {
  environmentId: scope.environmentId,
  id: scope.projectId,
  workspaceRoot: "/repo",
  archivedAt: null as string | null,
};
const archivedAt = "2026-01-01T00:00:00.000Z";

const setThread = (value: typeof thread) =>
  appAtomRegistry.set(
    environmentThreadShells.threadShellAtom(scope) as unknown as Atom.Writable<unknown>,
    value,
  );
const setProject = (value: typeof project) =>
  appAtomRegistry.set(
    environmentProjects.projectAtom({
      environmentId: value.environmentId,
      projectId: value.id,
    }) as unknown as Atom.Writable<unknown>,
    value,
  );

function openPage(
  options: {
    readonly scope?: NativePluginScope;
    readonly draft?: string;
    readonly thread?: Partial<typeof thread>;
    readonly project?: Partial<typeof project>;
  } = {},
) {
  setThread({ ...thread, ...options.thread });
  setProject({ ...project, ...options.project });
  setProject({ ...project, id: otherProjectId });
  rs.mocked(getComposerDraftSnapshot).mockReturnValue({
    text: options.draft ?? "Keep this draft",
    attachments: [],
  });
  rs.mocked(insertComposerDraftContext).mockReset().mockReturnValue(true);
  const page = createNativeComposerTokenInserter(options.scope ?? scope);
  return { page, [Symbol.dispose]: page.dispose };
}

it("refuses file tokens that could leave the workspace and stays usable for a safe path", () => {
  using host = openPage();
  for (const path of [
    "/etc/passwd",
    "\\\\host\\share",
    "C:\\secret",
    "file:///secret",
    "~/secret",
    "src\\..\\secret",
    "src/./file.ts",
    "src//file.ts",
    "src/file\n.ts",
    " src/file.ts",
  ])
    expect(host.page.insert({ kind: "file", path }), JSON.stringify(path)).toBe(false);
  expect(insertComposerDraftContext).not.toHaveBeenCalled();
  expect(host.page.insert({ kind: "file", path: "src\\main.ts" })).toBe(true);
  expect(rs.mocked(insertComposerDraftContext).mock.calls[0]![1].context.records).toMatchObject([
    { kind: "mention", path: "src/main.ts" },
  ]);
});

it("enforces the token contract and the provider's message limit including added spaces", () => {
  {
    using host = openPage({ draft: "" });
    const extraField = { kind: "text" as const, text: "x", nativeCommand: "arbitrary" };
    expect(host.page.insert({ kind: "text", text: "a".repeat(8193) })).toBe(false);
    expect(host.page.insert({ kind: "file", path: "a".repeat(2049) })).toBe(false);
    expect(host.page.insert(extraField)).toBe(false);
    expect(insertComposerDraftContext).not.toHaveBeenCalled();
    expect(host.page.insert({ kind: "text", text: "a".repeat(8192) })).toBe(true);
  }
  // One character plus the separating and trailing spaces needs room for three.
  for (const [room, accepted] of [
    [2, false],
    [3, true],
  ] as const) {
    using host = openPage({ draft: "a".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - room) });
    expect(host.page.insert({ kind: "text", text: "x" })).toBe(accepted);
    expect(insertComposerDraftContext).toHaveBeenCalledTimes(accepted ? 1 : 0);
  }
});

it.each([
  ["has no thread", { scope: { environmentId: scope.environmentId, projectId: scope.projectId } }],
  ["has no project", { scope: { environmentId: scope.environmentId, threadId: scope.threadId } }],
  ["names another existing project", { scope: { ...scope, projectId: otherProjectId } }],
  ["names an archived thread", { thread: { archivedAt } }],
  ["names a deleted thread", { thread: { deletedAt: archivedAt } }],
  ["names an archived project", { project: { archivedAt } }],
])("never binds a draft when the page scope %s", (_name, options) => {
  using host = openPage(options);
  expect(host.page.canInsert).toBe(false);
  expect(host.page.insert({ kind: "text", text: "Wrong draft" })).toBe(false);
  expect(insertComposerDraftContext).not.toHaveBeenCalled();
});

it.each(["before", "after"])(
  "does not insert into a thread whose question arrived %s the page opened, even once answered",
  (arrival) => {
    using host = openPage({ thread: { hasPendingUserInput: arrival === "before" } });
    expect(host.page.canInsert).toBe(arrival === "after");
    setThread({ ...thread, hasPendingUserInput: true });
    expect(host.page.canInsert).toBe(false);
    setThread(thread);
    expect(host.page.insert({ kind: "text", text: "Not an answer" })).toBe(false);
    expect(insertComposerDraftContext).not.toHaveBeenCalled();
  },
);
