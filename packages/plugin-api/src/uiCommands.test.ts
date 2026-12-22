import { describe, expect, it } from "vite-plus/test";

import { createComposerController, type ComposerSnapshot } from "./ui.ts";
import { runUiCommand, type UiCommandInvocation } from "./uiCommands.ts";

const snapshot: ComposerSnapshot = {
  environmentId: "environment",
  projectId: "project",
  threadId: "thread",
  draftKey: "draft",
  revision: 0,
  text: "",
  attachmentCount: 0,
  canEdit: true,
  canSubmit: true,
  disabledReason: null,
  isRunning: false,
  interactionMode: "default",
  modelSelection: null,
  availableModels: [],
};
const scope = { environmentId: "environment", projectId: "project", threadId: "thread" } as never;

describe("UI commands", () => {
  it("lets a composer command edit only while its run is current", async () => {
    const edits: string[] = [];
    const owner = createComposerController(snapshot, {
      appendText: (text) => {
        edits.push(text);
      },
      replaceText: () => {},
      requestSubmit: () => {},
      requestInteractionMode: () => {},
      requestModelSelection: () => {},
    });
    let retained: UiCommandInvocation | undefined;
    const command = {
      title: "Insert",
      scope: "composer" as const,
      searchTerms: [],
      execute: (invocation: UiCommandInvocation) => {
        retained = invocation;
        invocation.actions?.appendText("during");
      },
    };
    await expect(runUiCommand(command, scope, owner.controller, () => true)).resolves.toBe(
      "completed",
    );
    expect(retained?.actions?.appendText("after")).toBe(false);
    expect(edits).toEqual(["during"]);
    expect(retained?.scope).toEqual(scope);
    expect(retained?.signal.aborted).toBe(true);
  });

  it("refuses unavailable scopes and reports failures and moved scopes", async () => {
    const base = { title: "Run", searchTerms: [], execute: () => {} };
    const project = { environmentId: "environment", projectId: "project" } as never;
    await expect(
      runUiCommand({ ...base, scope: "thread" }, project, undefined, () => true),
    ).resolves.toBe("unavailable");
    await expect(
      runUiCommand({ ...base, scope: "composer" }, scope, undefined, () => true),
    ).resolves.toBe("unavailable");
    await expect(
      runUiCommand(
        { ...base, scope: "project", available: () => false },
        scope,
        undefined,
        () => true,
      ),
    ).resolves.toBe("unavailable");
    await expect(
      runUiCommand(
        {
          ...base,
          scope: "project",
          execute: () => {
            throw new Error("broken");
          },
        },
        scope,
        undefined,
        () => true,
      ),
    ).resolves.toBe("failed");
    let current = true;
    await expect(
      runUiCommand(
        {
          ...base,
          scope: "project",
          execute: async () => {
            current = false;
          },
        },
        scope,
        undefined,
        () => current,
      ),
    ).resolves.toBe("changed");
  });
});
