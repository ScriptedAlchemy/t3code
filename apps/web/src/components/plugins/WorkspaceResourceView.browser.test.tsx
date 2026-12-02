import type { WorkspaceObservation, WorkspaceResource } from "@t3tools/plugin-api/ui";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import "~/index.css";

import { render } from "../../../test/render";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { WorkspaceSourceSnapshot } from "./WorkspaceResourceView";
import { WorkspaceHostContext } from "./workspaceHostContext";
import { createWorkspaceObservationOwner } from "./workspaceObservations";

vi.mock(import("~/components/DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

describe("workspace source capture", () => {
  it("reveals a source line without reporting a user interaction", async () => {
    const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
    const resource: WorkspaceResource = {
      kind: "file",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      path: "src/long.ts",
      line: 250,
    };
    const captures = createWorkspaceObservationOwner(scope);
    const interact = vi.fn();
    const text = Array.from(
      { length: 400 },
      (_, index) => `const line${index + 1} = ${index + 1};`,
    ).join("\n");
    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(
      <WorkspaceHostContext
        value={{
          scope,
          captures,
          connection: {},
          canCapture: true,
          canReadFiles: true,
          resourceAllowed: () => true,
        }}
      >
        <div className="flex h-100 flex-col">
          <WorkspaceSourceSnapshot
            resource={resource}
            name="long.ts"
            label="Workspace file snapshot"
            snapshot={{ text, truncated: false }}
            onUserInteraction={interact}
          />
        </div>
      </WorkspaceHostContext>,
    );
    await vi.waitFor(() =>
      expect(
        screen.container
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector('[data-line="250"]'),
      ).toBeInstanceOf(HTMLElement),
    );
    expect(interact).not.toHaveBeenCalled();
  });

  it("freezes displayed bytes while paused, then replaces the capture on resume and revokes it on unmount", async () => {
    const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
    const resource: WorkspaceResource = {
      kind: "file",
      environmentId: scope.environmentId,
      threadId: scope.threadId,
      path: "src/example.ts",
    };
    const captures = createWorkspaceObservationOwner(scope);
    const connection = {};
    const resourceAllowed = () => true;
    const observations = vi.fn<(observation: WorkspaceObservation | null) => void>();
    const host = {
      scope,
      captures,
      connection,
      resourceAllowed,
      canCapture: true,
      canReadFiles: true,
    };
    const current = { scope, connection, resourceAllowed, canAttach: true };
    const view = (text: string, live: boolean) => (
      <WorkspaceHostContext value={host}>
        <div className="flex h-100 flex-col">
          <WorkspaceSourceSnapshot
            resource={resource}
            name="example.ts"
            label="Current workspace file"
            snapshot={{ text, truncated: false }}
            live={live}
            onObservationChange={observations}
          />
        </div>
      </WorkspaceHostContext>
    );
    await getSyntaxHighlighterPromise("typescript");
    await using screen = await render(view("const original = 1;\n", true));
    const body = () =>
      screen.container.querySelector("diffs-container")?.shadowRoot?.textContent ?? "";
    await vi.waitFor(() => expect(body()).toContain("original"));
    const first = observations.mock.calls.at(-1)![0]!;
    expect(captures.resolve(first, current)).toMatchObject({ text: "const original = 1;\n" });

    await screen.rerender(view("const changed = 2;\n", false));
    expect(body()).toContain("original");
    expect(body()).not.toContain("changed");
    expect(captures.resolve(first, current)).toMatchObject({ text: "const original = 1;\n" });

    await screen.rerender(view("const changed = 2;\n", true));
    await vi.waitFor(() => expect(body()).toContain("changed"));
    const latest = observations.mock.calls.at(-1)![0]!;
    expect(latest.id).not.toBe(first.id);
    expect(captures.resolve(first, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
    expect(captures.resolve(latest, current)).toMatchObject({ text: "const changed = 2;\n" });
    await screen.unmount();
    expect(captures.resolve(latest, current)).toEqual({
      status: "refused",
      reason: "stale-observation",
    });
  });
});
