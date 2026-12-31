import { describe, expect, it } from "@rstest/core";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { actionIdRetainedElsewhere, planActionSave } from "./projectActions.ts";
import { actionChangeNeedsConfirmation, mayWriteActionChange } from "./projectActionsRules.ts";

const script = (id: string, extra: Partial<ProjectScript> = {}): ProjectScript =>
  ({
    id,
    name: id,
    command: `run ${id}`,
    icon: "play",
    runOnWorktreeCreate: false,
    ...extra,
  }) as ProjectScript;
const settings = {
  defaultProjectScripts: [],
  projectScriptOverrides: {},
  projectSettingsOverrides: {},
  projectSettingsFolded: true,
} as unknown as ServerSettings;
const p = "p" as ProjectId;

describe("project actions", () => {
  it("asks before a command the user has not agreed to can run", () => {
    expect(actionChangeNeedsConfirmation(undefined, script("a"))).toBe(true);
    expect(actionChangeNeedsConfirmation(script("a"), script("a", { name: "b" }))).toBe(false);
    expect(actionChangeNeedsConfirmation(script("a"), script("a", { command: "rm -rf x" }))).toBe(
      true,
    );
    expect(
      actionChangeNeedsConfirmation(script("a"), script("a", { runOnWorktreeCreate: true })),
    ).toBe(true);
    expect(actionChangeNeedsConfirmation(script("a"), script("a", { runOnSettle: true }))).toBe(
      true,
    );
    expect(
      actionChangeNeedsConfirmation(
        script("a", { runOnSettle: true }),
        script("a", { runOnSettle: false }),
      ),
    ).toBe(false);
  });

  it("writes only with access, over what the editor opened, and a new action only on a free id", () => {
    const current = [script("a")];
    expect(mayWriteActionChange({ canWrite: true, opened: script("a"), id: "a", current })).toBe(
      true,
    );
    expect(mayWriteActionChange({ canWrite: false, opened: script("a"), id: "a", current })).toBe(
      false,
    );
    expect(
      mayWriteActionChange({
        canWrite: true,
        opened: script("a", { command: "old" }),
        id: "a",
        current,
      }),
    ).toBe(false);
    expect(mayWriteActionChange({ canWrite: true, opened: null, id: "a", current })).toBe(false);
    expect(mayWriteActionChange({ canWrite: true, opened: null, id: "b", current })).toBe(true);
  });

  it("saves as web's editor does, keeping a desktop preview and releasing claimed roles", () => {
    const current = [
      script("setup", { runOnWorktreeCreate: true }),
      script("web", { previewUrl: "http://localhost:3000", autoOpenPreview: true }),
    ];
    const fields = {
      name: "web",
      command: "pnpm dev",
      icon: "play" as const,
      runOnWorktreeCreate: true,
      waitForSetup: false,
      runOnSettle: false,
      stopOnSettle: false,
    };
    const plan = planActionSave({ settings, environmentProjects: [], current, id: "web", fields });
    expect(plan.script).toMatchObject({ command: "pnpm dev", previewUrl: "http://localhost:3000" });
    expect(plan.next.find((entry) => entry.id === "setup")?.runOnWorktreeCreate).toBe(false);
    const added = planActionSave({ settings, environmentProjects: [], current, id: null, fields });
    expect(added.id).toBe("web-2");
    expect(added.next).toHaveLength(3);
  });

  it("keeps a deleted action's shortcut while its id names an action elsewhere", () => {
    const withDefault = { ...settings, defaultProjectScripts: [script("a")] } as ServerSettings;
    expect(
      actionIdRetainedElsewhere({
        settings: withDefault,
        projectId: p,
        id: "a",
        otherProjects: [],
      }),
    ).toBe(true);
    expect(actionIdRetainedElsewhere({ settings, projectId: p, id: "a", otherProjects: [] })).toBe(
      false,
    );
  });
});
