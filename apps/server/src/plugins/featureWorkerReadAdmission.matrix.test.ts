import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "effect-rstest";

import {
  admitWorkerRead,
  MAX_PAIRED_ANCESTRY_LINKS,
  type AdmissionProject,
  type AdmissionThread,
} from "./featureWorkerReadAdmission.ts";

const environmentId = EnvironmentId.make("environment-matrix");
const projectId = ProjectId.make("project-matrix");
const otherProjectId = ProjectId.make("project-other-matrix");
const fullScopes: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
];

const project: AdmissionProject = {
  projectId,
  workspaceRoot: "/repo-matrix",
  createdAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  deletedAt: null,
};

const operation = {
  pluginId: "example/matrix",
  releaseId: "matrix-v1",
  generation: "generation-matrix",
  operationId: "inspect",
  operationVersion: "1",
};

interface NodeSpec {
  readonly id: string;
  readonly parent: string | null;
  readonly patch?: Partial<AdmissionThread>;
}

/** The top of a spec's parent chain, or one shared id for every chain that enters a cycle. */
function declaredRoot(specs: ReadonlyArray<NodeSpec>, spec: NodeSpec): string {
  const byId = new Map(specs.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  let node = spec;
  while (node.parent !== null) {
    if (seen.has(node.id)) return "cycle-root";
    seen.add(node.id);
    const parent = byId.get(node.parent);
    if (parent === undefined) return node.parent;
    node = parent;
  }
  return node.id;
}

/** Builds subagent thread records keyed by id; the ancestry lookup is the returned Map. */
function buildMap(specs: ReadonlyArray<NodeSpec>): Map<ThreadId, AdmissionThread> {
  const map = new Map<ThreadId, AdmissionThread>();
  for (const spec of specs) {
    const thread: AdmissionThread = {
      id: ThreadId.make(spec.id),
      projectId,
      lineage: {
        parentThreadId: spec.parent === null ? null : ThreadId.make(spec.parent),
        relationshipToParent: spec.parent === null ? null : "subagent",
        rootThreadId: ThreadId.make(declaredRoot(specs, spec)),
      },
      forkedFrom: null,
      createdAt: { epochMilliseconds: 0 },
      branch: null,
      archivedAt: null,
      deletedAt: null,
      worktreePath: null,
      ...spec.patch,
    };
    map.set(thread.id, thread);
  }
  return map;
}

const requireNode = (map: Map<ThreadId, AdmissionThread>, id: string): AdmissionThread => {
  const thread = map.get(ThreadId.make(id));
  if (thread === undefined) throw new Error(`missing fixture thread: ${id}`);
  return thread;
};

const admitWith = (
  map: Map<ThreadId, AdmissionThread>,
  invoking: AdmissionThread,
  target: AdmissionThread,
) =>
  admitWorkerRead({
    scopes: fullScopes,
    environmentId,
    requestedEnvironmentId: environmentId,
    project,
    invoking,
    target,
    consent: { hop: "local", admitted: operation, requested: operation, declared: true },
    ancestry: (id) => map.get(id),
  });

describe("admitWorkerRead ancestry matrix", () => {
  describe("cycles", () => {
    it("refuses target→invoking→target (a cycle through the invoking thread)", () => {
      const map = buildMap([
        { id: "cycle-through-target", parent: "cycle-through-invoking" },
        { id: "cycle-through-invoking", parent: "cycle-through-target" },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "cycle-through-invoking"),
        requireNode(map, "cycle-through-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("refuses a cycle above invoking (invoking→a→b→a)", () => {
      const map = buildMap([
        { id: "cycle-above-target", parent: "cycle-above-invoking" },
        { id: "cycle-above-invoking", parent: "cycle-above-a" },
        { id: "cycle-above-a", parent: "cycle-above-b" },
        { id: "cycle-above-b", parent: "cycle-above-a" },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "cycle-above-invoking"),
        requireNode(map, "cycle-above-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("refuses a self-parented target", () => {
      const map = buildMap([
        { id: "self-parent-invoking", parent: null },
        { id: "self-parent-target", parent: "self-parent-target" },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "self-parent-invoking"),
        requireNode(map, "self-parent-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "not-paired" });
    });
  });

  describe("depth limit", () => {
    // d0 is the root; dN is N links below d0. d64 carries the asserted target checkout.
    const depthMap = buildMap(
      Array.from({ length: MAX_PAIRED_ANCESTRY_LINKS + 2 }, (_, index): NodeSpec => ({
        id: `d${index}`,
        parent: index === 0 ? null : `d${index - 1}`,
        ...(index === MAX_PAIRED_ANCESTRY_LINKS
          ? { patch: { worktreePath: "/worktrees/depth-boundary" } }
          : {}),
      })),
    );

    const depthCases: ReadonlyArray<{
      name: string;
      invokingId: string;
      targetId: string;
      verdict: "admitted" | "not-paired";
    }> = [
      {
        name: "invoking is root and target is exactly 64 links below",
        invokingId: "d0",
        targetId: "d64",
        verdict: "admitted",
      },
      {
        name: "invoking is root and target is 65 links below",
        invokingId: "d0",
        targetId: "d65",
        verdict: "not-paired",
      },
      {
        name: "invoking is 1 link below root and target is 63 below invoking (64 total)",
        invokingId: "d1",
        targetId: "d64",
        verdict: "admitted",
      },
      {
        name: "invoking is 1 link below root and target is 64 below invoking (65 total)",
        invokingId: "d1",
        targetId: "d65",
        verdict: "not-paired",
      },
    ];

    it("pins the shared link bound to 64", () => {
      expect(MAX_PAIRED_ANCESTRY_LINKS).toBe(64);
    });

    it.each(depthCases)("$name", ({ invokingId, targetId, verdict }) => {
      const result = admitWith(
        depthMap,
        requireNode(depthMap, invokingId),
        requireNode(depthMap, targetId),
      );
      if (verdict === "admitted") {
        expect(result).toEqual({ admitted: true, checkout: "/worktrees/depth-boundary" });
      } else {
        expect(result).toEqual({ admitted: false, reason: "not-paired" });
      }
    });
  });

  describe("deleted and missing ancestors", () => {
    it("refuses a deleted intermediate thread strictly between target and invoking", () => {
      // Policy: a deleted thread between target and invoking hides its subtree, so the pairing breaks.
      const map = buildMap([
        { id: "deleted-between-target", parent: "deleted-between-middle" },
        {
          id: "deleted-between-middle",
          parent: "deleted-between-invoking",
          patch: { deletedAt: "2026-12-01T00:00:00.000Z" },
        },
        { id: "deleted-between-invoking", parent: null },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "deleted-between-invoking"),
        requireNode(map, "deleted-between-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "not-paired" });
    });

    it("still admits when the deleted thread sits above invoking", () => {
      const map = buildMap([
        {
          id: "deleted-above-target",
          parent: "deleted-above-invoking",
          patch: { worktreePath: "/worktrees/deleted-above-target" },
        },
        { id: "deleted-above-invoking", parent: "deleted-above-ancestor" },
        {
          id: "deleted-above-ancestor",
          parent: "deleted-above-root",
          patch: { deletedAt: "2026-12-01T00:00:00.000Z" },
        },
        { id: "deleted-above-root", parent: null },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "deleted-above-invoking"),
        requireNode(map, "deleted-above-target"),
      );
      expect(result).toEqual({ admitted: true, checkout: "/worktrees/deleted-above-target" });
    });

    it("refuses a missing (purged) thread above invoking", () => {
      const map = buildMap([
        { id: "missing-above-target", parent: "missing-above-invoking" },
        { id: "missing-above-invoking", parent: "missing-above-purged" },
        // "missing-above-purged" is deliberately absent from the ancestry Map.
      ]);
      const result = admitWith(
        map,
        requireNode(map, "missing-above-invoking"),
        requireNode(map, "missing-above-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "not-paired" });
    });
  });

  describe("cross-project", () => {
    it("refuses a target in another project as invalid-scope", () => {
      const map = buildMap([
        { id: "cross-project-target-invoking", parent: null },
        {
          id: "cross-project-target",
          parent: "cross-project-target-invoking",
          patch: { projectId: otherProjectId },
        },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "cross-project-target-invoking"),
        requireNode(map, "cross-project-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "invalid-scope" });
    });

    it("refuses a same-project target whose intermediate parent is in another project", () => {
      const map = buildMap([
        { id: "cross-project-middle-invoking", parent: null },
        {
          id: "cross-project-middle-parent",
          parent: "cross-project-middle-invoking",
          patch: { projectId: otherProjectId },
        },
        { id: "cross-project-middle-target", parent: "cross-project-middle-parent" },
      ]);
      const result = admitWith(
        map,
        requireNode(map, "cross-project-middle-invoking"),
        requireNode(map, "cross-project-middle-target"),
      );
      expect(result).toEqual({ admitted: false, reason: "not-paired" });
    });
  });
});
