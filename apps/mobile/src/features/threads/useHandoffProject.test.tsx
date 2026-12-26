import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, rs } from "@rstest/core";

const dispatch = rs.fn();
rs.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
  useNavigation: () => ({ dispatch }),
}));
rs.mock("../../state/entities", () => ({
  useThreadShell: () => ({ projectId: "project-source" }),
  useProject: () => ({
    title: "web",
    workspaceRoot: "/home/me/repo/apps/web",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/repo",
      rootPath: "/home/me/repo",
      locator: { remoteUrl: "https://github.com/acme/repo.git" },
    },
  }),
  useProjects: () => [],
}));
rs.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
rs.mock("../../components/ui/ListChoiceRow", () => ({ ListChoiceRow: () => null }));
rs.mock("../settings/components/SettingsSection", () => ({ SettingsSection: () => null }));

const { useHandoffProject } = await import("./useHandoffProject");

it("clones a nested source project with its folder below the repository root", () => {
  let clone: (() => void) | undefined;
  function Probe() {
    const result = useHandoffProject(
      { environmentId: EnvironmentId.make("env-source"), threadId: ThreadId.make("thread-1") },
      EnvironmentId.make("env-target"),
      true,
      false,
    );
    useLayoutEffect(() => {
      clone = result.clone;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  clone!();
  act(() => root.unmount());

  expect(dispatch).toHaveBeenCalledWith({
    name: "AddProjectDestination",
    params: expect.objectContaining({
      environmentId: EnvironmentId.make("env-target"),
      remoteUrl: "https://github.com/acme/repo.git",
      subdirectory: "apps/web",
    }),
  });
});
