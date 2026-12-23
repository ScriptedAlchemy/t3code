import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, rs } from "@rstest/core";

import { act, render } from "../../test/render";

const clone = rs.hoisted(() => rs.fn());
const snapshots = rs.hoisted(() => rs.fn<() => ReadonlyArray<ProjectCloneSnapshot>>());

rs.mock(import("../lib/addProjectToMachine"), () => ({
  ...actualLibAddProjectToMachine,
  addProjectToMachine: clone,
}));
rs.mock(import("../state/projectClones"), () => ({
  ...actualStateProjectClones,
  // Clones land on the target machine only.
  useEnvironmentProjectClones: (environmentId) =>
    environmentId === "environment-2" ? snapshots() : [],
}));

const project = rs.hoisted(() => {
  let value: unknown = null;
  const listeners = new Set<() => void>();
  return {
    // Each test starts from no project and no listeners left by an earlier test.
    setup: (initial: unknown) => {
      value = initial;
      listeners.clear();
    },
    get: () => value,
    set: (next: unknown) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

rs.mock(import("../state/entities"), () => {
  const { useSyncExternalStore } = react2;
  return {
    ...actualStateEntities,
    readProject: (() => project.get()) as never,
    subscribeProject: ((_ref: unknown, listener: (value: unknown) => void) =>
      project.subscribe(() => listener(project.get()))) as never,
    useProject: (() => useSyncExternalStore(project.subscribe, project.get)) as never,
  };
});
rs.mock(import("../state/environments"), () => ({
  ...actualStateEnvironments,
  useEnvironments: (() => ({
    environments: [
      { environmentId: EnvironmentId.make("environment-2") },
      {
        environmentId: EnvironmentId.make("environment-3"),
        serverConfig: {
          environment: {
            platform: { machine: "linux" },
            capabilities: { ignoredFileListing: true, ignoredFileSearch: true },
          },
        },
      },
    ],
  })) as never,
}));
rs.mock(import("../state/projects"), () => {
  const { AsyncResult, Atom } = effectReactivity;
  const actual = actualStateProjects;
  const listing = Atom.make(
    AsyncResult.success({ files: [{ path: ".env", byteLength: 12 }], truncated: true }),
  );
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, listIgnoredFiles: () => listing },
  };
});
rs.mock(import("../hooks/useHandleNewThread"), () => ({
  ...actualHooksUseHandleNewThread,
  useNewThreadHandler: (() => () => undefined) as never,
}));
rs.mock(import("../hooks/useAddProjectTargets"), () => ({
  ...actualHooksUseAddProjectTargets,
  useAddProjectTargets: () => [
    {
      environmentId: EnvironmentId.make("environment-2"),
      label: "Remote machine",
      machine: "linux",
    },
  ],
}));
rs.mock(import("../hooks/useLogicalProjectEnvironments"), () => ({
  ...actualHooksUseLogicalProjectEnvironments,
  useLogicalProjectEnvironments: (() => []) as never,
}));
rs.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
}));
import {
  AddProjectToMachineDialogHost,
  openAddProjectToMachine,
} from "./AddProjectToMachineDialog";
import * as actualLibAddProjectToMachine from "../lib/addProjectToMachine" with {
  rstest: "importActual",
};
import * as actualStateProjectClones from "../state/projectClones" with { rstest: "importActual" };
import * as react2 from "react" with { rstest: "importActual" };
import * as actualStateEntities from "../state/entities" with { rstest: "importActual" };
import * as actualStateEnvironments from "../state/environments" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as actualStateProjects from "../state/projects" with { rstest: "importActual" };
import * as actualHooksUseHandleNewThread from "../hooks/useHandleNewThread" with {
  rstest: "importActual",
};
import * as actualHooksUseAddProjectTargets from "../hooks/useAddProjectTargets" with {
  rstest: "importActual",
};
import * as actualHooksUseLogicalProjectEnvironments from "../hooks/useLogicalProjectEnvironments" with {
  rstest: "importActual",
};
import { pressKeys } from "../../test/browserActions";

const environmentId = EnvironmentId.make("environment-1");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const PROJECT = {
  environmentId,
  id: projectRef.projectId,
  title: "Repo",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
};

describe("AddProjectToMachineDialog", () => {
  it("keeps the move waiting in the clone dialog until project setup finishes", async () => {
    project.setup(PROJECT);
    const ready = Promise.withResolvers<ProjectId>();
    clone.mockImplementationOnce(() => ready.promise);
    const onReady = rs.fn();
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId, onReady }));
    await screen.getByRole("textbox", { name: /^Folder on/ }).fill("/checkout");
    await pressKeys("{Enter}");
    await expect.element(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(onReady).not.toHaveBeenCalled();
    const projectId = ProjectId.make("cloned-project");
    await act(() => ready.resolve(projectId));
    await expect.element(screen.getByRole("dialog")).not.toBeAttached();
    expect(onReady).toHaveBeenCalledWith(scopeProjectRef(targetEnvironmentId, projectId));
  });
});
