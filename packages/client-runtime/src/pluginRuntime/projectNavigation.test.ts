import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@rstest/core";

import {
  projectNavigationDestinations,
  type ProjectNavigationProject,
} from "./projectNavigation.ts";

const environmentId = EnvironmentId.make("owned");

function project(id: string, overrides: Partial<ProjectNavigationProject> = {}) {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: "Same label",
    workspaceRoot: `/private/${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } satisfies ProjectNavigationProject;
}

describe("project navigation destinations", () => {
  it("discloses only admitted project labels and IDs from the owning environment", () => {
    const projects = [
      project("b"),
      { ...project("a"), threadId: "private-thread" },
      project("z", { title: "Earlier label" }),
      project("elsewhere", { environmentId: EnvironmentId.make("other"), title: "Never" }),
      project("scratch", { isScratch: true }),
      project("archived", { archivedAt: "2026-01-02T00:00:00.000Z" }),
    ];
    const generation = expect.any(String);
    const { destinations, incarnations } = projectNavigationDestinations(environmentId, projects);
    // Strict equality rejects any extra public field such as a root, thread or timestamp.
    expect(destinations).toStrictEqual([
      { projectId: "z", label: "Earlier label", generation },
      { projectId: "a", label: "Same label", generation },
      { projectId: "b", label: "Same label", generation },
    ]);
    expect([...incarnations.keys()].toSorted()).toEqual(["a", "b", "z"]);
  });

  it("renews a destination generation only for a replaced root or a recreated project", () => {
    const visited = project("visited", { title: "Visited" });
    const other = project("other");
    let known: ReturnType<typeof projectNavigationDestinations>["incarnations"] = new Map();
    const read = (...projects: ReadonlyArray<ProjectNavigationProject>) => {
      const next = projectNavigationDestinations(environmentId, projects, known);
      known = next.incarnations;
      return new Map<string, string | undefined>(
        next.destinations.map((item) => [item.projectId, item.generation]),
      );
    };
    const first = read(visited, other);
    expect(read({ ...visited, title: "Renamed" }, other)).toEqual(first);
    const replaced = read({ ...visited, workspaceRoot: "/private/replacement" }, other);
    expect(replaced.get("visited")).not.toBe(first.get("visited"));
    expect(replaced.get("other")).toBe(first.get("other"));
    const recreated = read({
      ...visited,
      workspaceRoot: "/private/replacement",
      createdAt: "2026-02-01T00:00:00.000Z",
    });
    expect(recreated.get("visited")).not.toBe(replaced.get("visited"));
    // A retired ID is forgotten, so its return under the same root is a new incarnation.
    expect([...known.keys()]).toEqual(["visited"]);
    expect(read(visited, other).get("other")).not.toBe(first.get("other"));
    for (const value of [...first.values(), ...replaced.values(), ...recreated.values()])
      expect(value).not.toMatch(/private|visited|replacement/);
  });
});
