import { page } from "@rstest/browser";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, rs } from "@rstest/core";

import { attachBlockedPluginContext } from "../../test/blockedPluginContext";
import { act, render } from "../../test/render";

const clone = rs.hoisted(() => rs.fn());
const openThread = rs.hoisted(() => rs.fn());
const route = rs.hoisted(() => ({ draftId: undefined as string | undefined }));
const snapshots = rs.hoisted(() => rs.fn<() => ReadonlyArray<ProjectCloneSnapshot>>());

rs.mock(import("@tanstack/react-router"), () => ({
  ...rs.requireActual<typeof import("@tanstack/react-router")>("@tanstack/react-router"),
  useParams: (() => ({ draftId: route.draftId })) as never,
}));
rs.mock(import("../lib/addProjectToMachine"), () => ({
  ...rs.requireActual<typeof import("../lib/addProjectToMachine")>("../lib/addProjectToMachine"),
  addProjectToMachine: clone,
}));
rs.mock(import("../state/projectClones"), () => ({
  ...rs.requireActual<typeof import("../state/projectClones")>("../state/projectClones"),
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
  const { useSyncExternalStore } = rs.requireActual<typeof import("react")>("react");
  return {
    ...rs.requireActual<typeof import("../state/entities")>("../state/entities"),
    readProject: (() => project.get()) as never,
    subscribeProject: ((_ref: unknown, listener: (value: unknown) => void) =>
      project.subscribe(() => listener(project.get()))) as never,
    useProject: (() => useSyncExternalStore(project.subscribe, project.get)) as never,
  };
});
rs.mock(import("../state/environments"), () => ({
  ...rs.requireActual<typeof import("../state/environments")>("../state/environments"),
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
  const { AsyncResult, Atom } =
    rs.requireActual<typeof import("effect/reactivity")>("effect/reactivity");
  const actual = rs.requireActual<typeof import("../state/projects")>("../state/projects");
  const listing = Atom.make(
    AsyncResult.success({ files: [{ path: ".env", byteLength: 12 }], truncated: true }),
  );
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, listIgnoredFiles: () => listing },
  };
});
rs.mock(import("../hooks/useHandleNewThread"), () => ({
  ...rs.requireActual<typeof import("../hooks/useHandleNewThread")>("../hooks/useHandleNewThread"),
  useNewThreadHandler: (() => openThread) as never,
}));
rs.mock(import("../hooks/useAddProjectTargets"), () => ({
  ...rs.requireActual<typeof import("../hooks/useAddProjectTargets")>(
    "../hooks/useAddProjectTargets",
  ),
  useAddProjectTargets: () => [
    {
      environmentId: EnvironmentId.make("environment-2"),
      label: "Remote machine",
      machine: "linux",
    },
  ],
}));
rs.mock(import("../hooks/useLogicalProjectEnvironments"), () => ({
  ...rs.requireActual<typeof import("../hooks/useLogicalProjectEnvironments")>(
    "../hooks/useLogicalProjectEnvironments",
  ),
  useLogicalProjectEnvironments: (() => []) as never,
}));
rs.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
}));
import {
  AddProjectToMachineDialogHost,
  openAddProjectToMachine,
} from "./AddProjectToMachineDialog";

import { pressKeys } from "../../test/browserActions";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { toastManager } from "./ui/toast";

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
    await using _screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId, onReady }));
    await page.getByRole("textbox", { name: /^Folder on/ }).fill("/checkout");
    await pressKeys("{Enter}");
    await expect.element(page.getByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(onReady).not.toHaveBeenCalled();
    const projectId = ProjectId.make("cloned-project");
    await act(() => ready.resolve(projectId));
    await expect.element(page.getByRole("dialog")).not.toBeAttached();
    expect(onReady).toHaveBeenCalledWith(scopeProjectRef(targetEnvironmentId, projectId));
  });

  it("opens a new draft on the clone when plugin context keeps the open one in place", async () => {
    project.setup(PROJECT);
    openThread.mockClear();
    const draftId = DraftId.make("draft-refused-clone");
    route.draftId = draftId;
    using _route = { [Symbol.dispose]: () => void (route.draftId = undefined) };
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setModelSelection(
      draftId,
      createModelSelection(ProviderInstanceId.make("codex"), "source-model"),
    );
    attachBlockedPluginContext(draftId, projectRef);
    const session = store.getDraftSession(draftId);
    const draft = store.getComposerDraft(draftId);
    const projectId = ProjectId.make("cloned-project");
    clone.mockResolvedValueOnce(projectId);
    using toast = rs.spyOn(toastManager, "add");
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using _screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId }));
    await page.getByRole("textbox", { name: /^Folder on/ }).fill("/checkout");
    await pressKeys("{Enter}");
    await rs.waitFor(() =>
      expect(openThread).toHaveBeenCalledExactlyOnceWith(
        scopeProjectRef(targetEnvironmentId, projectId),
      ),
    );
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Could not switch machine" }),
    );
    expect(store.getDraftSession(draftId)).toBe(session);
    expect(store.getComposerDraft(draftId)).toBe(draft);
  });
});
