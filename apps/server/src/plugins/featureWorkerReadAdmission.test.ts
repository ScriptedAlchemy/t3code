import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "effect-rstest";
import * as DateTime from "effect/DateTime";

import type { ProjectRow } from "../orchestration-v2/ProjectStore.ts";
import {
  admitWorkerRead,
  type AdmissionProject,
  type AdmissionThread,
  type DescendantReadConsent,
  type WorkerReadAdmissionInput,
} from "./featureWorkerReadAdmission.ts";

type StoredRecordsAssignable = [ProjectRow, OrchestrationV2AppThread] extends [
  AdmissionProject,
  AdmissionThread,
]
  ? true
  : never;

const epoch = DateTime.makeUnsafe(0);
const environmentId = EnvironmentId.make("environment-local");
const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const fullScopes: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
];

const project: AdmissionProject = {
  projectId,
  workspaceRoot: "/repo",
  createdAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  deletedAt: null,
};

const thread = (
  id: string,
  parent: string | null,
  overrides: Partial<AdmissionThread> = {},
): AdmissionThread => ({
  id: ThreadId.make(id),
  projectId,
  lineage: {
    parentThreadId: parent === null ? null : ThreadId.make(parent),
    relationshipToParent: parent === null ? null : "subagent",
    rootThreadId: ThreadId.make("root"),
  },
  forkedFrom: null,
  createdAt: epoch,
  branch: null,
  archivedAt: null,
  deletedAt: null,
  worktreePath: null,
  ...overrides,
});

// root ─┬─ invoking ── child ── grandchild
//       └─ sibling
const root = thread("root", null);
const invoking = thread("invoking", "root", { worktreePath: "/worktrees/invoking" });
const child = thread("child", "invoking", { worktreePath: "/worktrees/child" });
const grandchild = thread("grandchild", "child");
const sibling = thread("sibling", "root", { worktreePath: "/worktrees/sibling" });
const tree = new Map([root, invoking, child, grandchild, sibling].map((t) => [t.id, t]));

const operation = {
  pluginId: "example/worker",
  releaseId: "worker-v1",
  generation: "generation-1",
  operationId: "inspect",
  operationVersion: "1",
};
const consent: DescendantReadConsent = {
  hop: "local",
  admitted: operation,
  requested: operation,
  declared: true,
};

const admit = (overrides: Partial<WorkerReadAdmissionInput> = {}) =>
  admitWorkerRead({
    scopes: fullScopes,
    environmentId,
    requestedEnvironmentId: environmentId,
    project,
    invoking,
    consent,
    ancestry: (id) => tree.get(id),
    ...overrides,
  });

const unconsented = (overrides: Partial<WorkerReadAdmissionInput> = {}) => {
  const { consent: _, ...input } = {
    scopes: fullScopes,
    environmentId,
    requestedEnvironmentId: environmentId,
    project,
    invoking,
    ancestry: (id: ThreadId) => tree.get(id),
    ...overrides,
  };
  return admitWorkerRead(input);
};

describe("admitWorkerRead", () => {
  it("accepts the stored project and thread records FeatureRuntime already holds", () => {
    const assignable: StoredRecordsAssignable = true;
    expect(assignable).toBe(true);
  });

  it("admits the invoking thread's own worktree", () => {
    expect(admit()).toEqual({ admitted: true, checkout: "/worktrees/invoking" });
  });

  it("falls back to the project root when the invoking thread has no worktree", () => {
    expect(admit({ invoking: root })).toEqual({ admitted: true, checkout: "/repo" });
  });

  it.each([
    ["no scopes", []],
    ["orchestration read only", [AuthOrchestrationReadScope]],
    ["filesystem read only", [AuthFilesystemReadScope]],
  ] as const)("refuses a principal with %s", (_, scopes) => {
    expect(admit({ scopes })).toEqual({ admitted: false, reason: "forbidden" });
  });

  it("checks scopes before anything else", () => {
    expect(
      admit({
        scopes: [AuthOrchestrationReadScope],
        requestedEnvironmentId: EnvironmentId.make("environment-remote"),
      }),
    ).toEqual({ admitted: false, reason: "forbidden" });
  });

  it.each([
    ["another environment", { requestedEnvironmentId: EnvironmentId.make("environment-remote") }],
    ["a deleted project", { project: { ...project, deletedAt: "2026-12-01T00:00:00.000Z" } }],
    ["a deleted invoking thread", { invoking: { ...invoking, deletedAt: epoch } }],
    [
      "an invoking thread in another project",
      { invoking: { ...invoking, projectId: otherProjectId } },
    ],
  ] as const)("refuses %s as an invalid scope", (_, overrides) => {
    expect(admit(overrides)).toEqual({ admitted: false, reason: "invalid-scope" });
  });

  it("reports deletion before archival", () => {
    const gone = {
      ...project,
      archivedAt: "2026-11-01T00:00:00.000Z",
      deletedAt: "2026-12-01T00:00:00.000Z",
    };
    expect(admit({ project: gone })).toEqual({ admitted: false, reason: "invalid-scope" });
  });

  it.each([
    ["an archived project", { project: { ...project, archivedAt: "2026-12-01T00:00:00.000Z" } }],
    ["an archived invoking thread", { invoking: { ...invoking, archivedAt: epoch } }],
    ["an archived target", { target: { ...child, archivedAt: epoch } }],
  ] as const)("refuses %s as archived", (_, overrides) => {
    expect(admit(overrides)).toEqual({ admitted: false, reason: "archived" });
  });

  it("admits a direct child's worktree", () => {
    expect(admit({ target: child })).toEqual({ admitted: true, checkout: "/worktrees/child" });
  });

  it("admits a deeper descendant and falls back to the project root", () => {
    expect(admit({ target: grandchild })).toEqual({ admitted: true, checkout: "/repo" });
  });

  it.each([
    ["itself", invoking],
    ["a sibling", sibling],
    ["its parent", root],
  ])("never admits %s as a target", (_, target) => {
    expect(admit({ target })).toEqual({ admitted: false, reason: "not-paired" });
  });

  it("refuses a sibling's descendant", () => {
    const nephew = thread("nephew", "sibling");
    expect(admit({ target: nephew })).toEqual({ admitted: false, reason: "not-paired" });
  });

  it.each([
    ["a deleted target", { ...child, deletedAt: epoch }],
    ["a target in another project", { ...child, projectId: otherProjectId }],
  ])("refuses %s as an invalid scope", (_, target) => {
    expect(admit({ target })).toEqual({ admitted: false, reason: "invalid-scope" });
  });

  it("refuses a target whose parent link is missing", () => {
    const orphan = thread("orphan", "purged");
    expect(admit({ target: orphan })).toEqual({ admitted: false, reason: "not-paired" });
  });

  it("refuses a lookup that answers with a different thread", () => {
    const target = thread("impostor-child", "alias");
    const ancestry = (id: ThreadId) => (id === "alias" ? invoking : tree.get(id));
    expect(admit({ target, ancestry })).toEqual({ admitted: false, reason: "not-paired" });
  });

  describe("consent and hops", () => {
    it("refuses a descendant read without consent", () => {
      expect(unconsented({ target: child })).toEqual({
        admitted: false,
        reason: "not-consented",
      });
    });

    it("refuses an operation whose release did not declare descendant reads", () => {
      expect(admit({ target: child, consent: { ...consent, declared: false } })).toEqual({
        admitted: false,
        reason: "not-consented",
      });
    });

    it.each(["descendant", "peer"] as const)("refuses a second hop from a %s invocation", (hop) => {
      expect(admit({ target: child, consent: { ...consent, hop } })).toEqual({
        admitted: false,
        reason: "second-hop",
      });
    });

    it.each([
      ["plugin", { pluginId: "example/other" }],
      ["release", { releaseId: "worker-v2" }],
      ["generation", { generation: "generation-2" }],
      ["operation", { operationId: "other" }],
      ["operation version", { operationVersion: "2" }],
    ] as const)("refuses a request for a different %s", (_, patch) => {
      expect(
        admit({ target: child, consent: { ...consent, requested: { ...operation, ...patch } } }),
      ).toEqual({ admitted: false, reason: "incompatible" });
    });

    it("needs no consent for the invoking thread's own checkout", () => {
      expect(unconsented()).toEqual({
        admitted: true,
        checkout: "/worktrees/invoking",
      });
    });
  });

  describe("canonical lineage", () => {
    const withParent = (target: AdmissionThread, parent: AdmissionThread) =>
      admit({
        target,
        ancestry: (id) => (id === parent.id ? parent : tree.get(id)),
      });

    it.each([
      ["a fork", thread("forked", "invoking", {}), { relationshipToParent: "fork" as const }],
      ["a side chat", thread("side", "invoking"), { sideChat: true }],
    ])("refuses %s of the invoking thread", (_, base, lineage) => {
      const target = { ...base, lineage: { ...base.lineage, ...lineage } };
      expect(admit({ target })).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("refuses a thread forked from a run", () => {
      const target = thread("run-fork", "invoking", {
        forkedFrom: { type: "run" },
      });
      expect(admit({ target })).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("refuses a target declaring another root", () => {
      const target = thread("foreign-root", "invoking");
      const moved = { ...target, lineage: { ...target.lineage, rootThreadId: sibling.id } };
      expect(admit({ target: moved })).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("refuses a subagent below a fork between the two", () => {
      const fork = thread("middle-fork", "invoking");
      const forked = {
        ...fork,
        lineage: { ...fork.lineage, relationshipToParent: "fork" as const },
      };
      expect(withParent(thread("below-fork", "middle-fork"), forked)).toEqual({
        admitted: false,
        reason: "not-paired",
      });
    });

    it("refuses an archived thread between the two", () => {
      const archived = thread("archived-middle", "invoking", { archivedAt: epoch });
      expect(withParent(thread("below-archived", "archived-middle"), archived)).toEqual({
        admitted: false,
        reason: "not-paired",
      });
    });

    it.each([
      ["recreated", { createdAt: DateTime.makeUnsafe(1) }],
      ["moved to another worktree", { worktreePath: "/worktrees/elsewhere" }],
      ["switched to another branch", { branch: "other" }],
      ["deleted", { deletedAt: epoch }],
    ])("refuses when the stored invoking thread was %s", (_, patch) => {
      const stored = { ...invoking, ...patch };
      expect(
        admit({ target: child, ancestry: (id) => (id === invoking.id ? stored : tree.get(id)) }),
      ).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("refuses a root that still names a parent", () => {
      const rooted = { ...root, lineage: { ...root.lineage, parentThreadId: sibling.id } };
      expect(
        admit({ target: child, ancestry: (id) => (id === root.id ? rooted : tree.get(id)) }),
      ).toEqual({ admitted: false, reason: "not-paired" });
    });
  });
});
