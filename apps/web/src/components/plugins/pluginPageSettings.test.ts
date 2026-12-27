import {
  acceptsPluginSetting,
  extensionSettingKey,
  resolvePluginSetting,
} from "@t3tools/client-runtime/pluginCatalog/extensionSettings";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
} from "@t3tools/contracts/settings";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { PluginSettingField } from "@t3tools/plugin-api/ui";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "@rstest/core";

import {
  pluginSettingsPageLink,
  pluginSettingsSearch,
  type PluginSettingsWorld,
} from "./pluginPageSettings";

const field: PluginSettingField = {
  kind: "number",
  id: "history",
  label: "History",
  default: 10,
  scopes: ["environment", "project"],
};
const page = "example/tools/settings";
const env = extensionSettingKey(page, field.id, null);
const project = ProjectId.make("work");
const key = extensionSettingKey(page, field.id, project);

describe("extension settings values", () => {
  it("inherits defaults and environment values and resets a project without losing concurrent edits", () => {
    let saved = DEFAULT_SERVER_SETTINGS;
    const read = () => resolvePluginSetting(page, field, project, saved.extensionSettings);
    expect(read()).toEqual({ value: 10, source: "default" });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [env]: 20 } });
    expect(read()).toEqual({ value: 20, source: "environment" });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [key]: 30 } });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [env]: 40 } });
    expect(read()).toEqual({ value: 30, source: "project" });
    saved = applyServerSettingsPatch(saved, { extensionSettings: { [key]: null } });
    expect(read()).toEqual({ value: 40, source: "environment" });
    expect(
      resolvePluginSetting("different/plugin/settings", field, project, saved.extensionSettings),
    ).toEqual({ value: 10, source: "default" });
  });

  it("honors supported scopes and ignores incompatible saved values", () => {
    expect(
      resolvePluginSetting(page, { ...field, scopes: ["project"] }, project, {
        [env]: 40,
        [key]: true,
      }),
    ).toEqual({ value: 10, source: "default" });
    expect(acceptsPluginSetting(field, Number.NaN)).toBe(false);
  });

  it("accepts references only for credential fields, with provider authorization on save", () => {
    const credential: PluginSettingField = {
      kind: "secret-reference",
      default: null,
      scopes: ["environment"],
      id: "token",
      label: "Access token",
    };
    const reference = { provider: SecretProviderId.make("vault"), reference: "service/token" };
    expect(acceptsPluginSetting(credential, reference)).toBe(true);
    expect(acceptsPluginSetting(credential, "raw-token")).toBe(false);
    expect(acceptsPluginSetting(field, reference)).toBe(false);
    expect(
      requiredScopesForServerSettingsPatch({ extensionSettings: { [env]: reference } }),
    ).toEqual([AuthSettingsWriteScope, AuthProvidersManageScope]);
    expect(requiredScopesForServerSettingsPatch({ extensionSettings: { [env]: 5 } })).toEqual([
      AuthSettingsWriteScope,
    ]);
  });
});

const environmentId = EnvironmentId.make("env-a");
const otherEnvironmentId = EnvironmentId.make("env-b");
const threadId = ThreadId.make("thread-1");

function makeProject(
  id: string,
  overrides: Partial<EnvironmentProject> & { environmentId?: EnvironmentId } = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function shell(overrides: Partial<EnvironmentThreadShell> = {}) {
  return {
    environmentId,
    id: threadId,
    projectId: ProjectId.make("alpha"),
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  } as EnvironmentThreadShell;
}

function world(
  projects: ReadonlyArray<EnvironmentProject>,
  thread: EnvironmentThreadShell | null = shell(),
): PluginSettingsWorld {
  return {
    projects,
    thread: (ref) =>
      thread && ref.environmentId === thread.environmentId && ref.threadId === thread.id
        ? thread
        : null,
    grouping: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: environmentId,
  };
}

describe("scoped Settings target for a plugin page", () => {
  const alpha = makeProject("alpha");
  const projects = [alpha, makeProject("beta")];

  it("selects exactly the environment, checkout and live thread the page was opened in", () => {
    const scope = { environmentId, projectId: alpha.id, threadId };
    expect(pluginSettingsSearch(scope, world(projects))).toEqual({
      machine: environmentId,
      project: expect.any(String),
      projectId: alpha.id,
      checkout: `${environmentId}:/work/alpha`,
      threadId,
    });
    expect(pluginSettingsSearch({ environmentId }, world(projects))).toEqual({
      machine: environmentId,
    });
    expect(pluginSettingsSearch({}, world(projects))).toEqual({});
  });

  it("refuses a project the host cannot name instead of widening to its environment", () => {
    const refused = [
      { projectId: alpha.id },
      { environmentId, projectId: ProjectId.make("missing") },
      { environmentId: otherEnvironmentId, projectId: alpha.id },
    ];
    for (const scope of refused) expect(pluginSettingsSearch(scope, world(projects))).toBeNull();
    const archived = makeProject("alpha", { archivedAt: "2026-02-01T00:00:00.000Z" });
    expect(pluginSettingsSearch({ environmentId, projectId: alpha.id }, world([archived]))).toBe(
      null,
    );
    const scratch = makeProject("alpha", { isScratch: true });
    expect(pluginSettingsSearch({ environmentId, projectId: alpha.id }, world([scratch]))).toBe(
      null,
    );
  });

  it("refuses a duplicate of another project's checkout, which Settings lists once", () => {
    const duplicate = makeProject("alpha-copy", { workspaceRoot: alpha.workspaceRoot });
    const results = [alpha, duplicate].map((entry) =>
      pluginSettingsSearch({ environmentId, projectId: entry.id }, world([alpha, duplicate])),
    );
    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it("drops a thread that is gone, archived, deleted or in another project", () => {
    const base = { environmentId, projectId: alpha.id, threadId };
    const dropped = [
      null,
      shell({ archivedAt: "2026-02-01T00:00:00.000Z" }),
      shell({ deletedAt: "2026-02-01T00:00:00.000Z" }),
      shell({ projectId: ProjectId.make("beta") }),
    ];
    for (const thread of dropped) {
      const search = pluginSettingsSearch(base, world(projects, thread));
      expect(search).toMatchObject({ machine: environmentId });
      expect(search).not.toHaveProperty("threadId");
    }
    expect(pluginSettingsSearch({ environmentId, threadId }, world(projects))).toEqual({
      machine: environmentId,
      threadId,
    });
    expect(
      pluginSettingsSearch({ environmentId: otherEnvironmentId, threadId }, world(projects)),
    ).toEqual({ machine: otherEnvironmentId });
    expect(
      pluginSettingsSearch({ environmentId, threadId: "other-thread" }, world(projects)),
    ).toEqual({ machine: environmentId });
  });

  it("opens a page's options on its plugin's details page, with a scope only when it has one", () => {
    const link = { to: "/settings/plugins/$", params: { _splat: "example/plugin" } };
    const page = { id: "example/plugin/options" };
    expect(pluginSettingsPageLink(page)).toEqual({ ...link, search: { page: page.id } });
    expect(pluginSettingsPageLink(page, { machine: "env-a" }, "hit")).toEqual({
      ...link,
      search: { page: page.id, machine: "env-a", resultKey: "hit" },
    });
  });
});
