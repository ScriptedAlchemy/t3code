import {
  EnvironmentId,
  ProjectId,
  ServerConfig,
  type ThreadPolicyDefaultSelection,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";
import type { ScopedSettingsPatch } from "./scopedSettings";

const environmentId = EnvironmentId.make("thread-type-settings");
const projectId = ProjectId.make("thread-type-project");
const declared = {
  kind: { pluginId: "example/review", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { mode: "thorough" },
};
const state = vi.hoisted(
  (): {
    selection: ThreadPolicyDefaultSelection;
    declared: typeof declared | undefined;
    updateSettings: ReturnType<typeof vi.fn<(patch: ScopedSettingsPatch) => void>>;
  } => ({
    selection: null,
    declared: undefined,
    updateSettings: vi.fn<(patch: ScopedSettingsPatch) => void>(),
  }),
);

const decodeConfig = Schema.decodeSync(ServerConfig);
const config = () =>
  decodeConfig({
    environment: {
      environmentId,
      label: "Desk",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: 2,
      capabilities: {},
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace/thread-type",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: { defaultThreadPolicySelection: state.selection },
    ...(state.declared === undefined ? {} : { distributionThreadPolicyDefault: state.declared }),
  });
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Desk",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    pinned: false,
    entry: {
      target: {
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      } as never,
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    get serverConfig() {
      return config();
    },
  } as EnvironmentPresentation,
];
const projects: Project[] = [
  {
    id: projectId,
    environmentId,
    title: "Thread type project",
    workspaceRoot: "/workspace/thread-type",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-14T00:00:00.000Z",
    updatedAt: "2026-11-14T00:00:00.000Z",
  },
];

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([environmentId]),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () => new Map([[environmentId, config()]]),
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useUpdateScopedSettings: () => state.updateSettings,
}));

import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});

it("offers the distribution default only where declared, shows the effective pick, and resets", async () => {
  state.updateSettings.mockReset();
  state.selection = null;
  state.declared = undefined;
  await using screen = await render(
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      <ProjectDefaultsSettings category="project" />
    </SettingsScopeProvider>,
    { router: "/settings/projects" },
  );
  const trigger = page.getByRole("combobox", { name: "Default thread type" });
  await expect.element(trigger).toHaveTextContent("Built-in chat");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("option", { name: "Built-in chat" })).toBeVisible();
  expect(page.getByRole("option", { name: "Distribution default" }).elements()).toHaveLength(0);
  await userEvent.keyboard("{Escape}");

  state.declared = declared;
  state.selection = "distribution";
  await screen.rerender(
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      <ProjectDefaultsSettings category="project" />
    </SettingsScopeProvider>,
  );
  await expect.element(trigger).toHaveTextContent("Distribution default");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: "Built-in chat" }));
  expect(state.updateSettings).toHaveBeenCalledWith({ defaultThreadPolicySelection: null });
});

it("shows a stored kind the server no longer offers so it can be reset", async () => {
  state.updateSettings.mockReset();
  state.selection = declared;
  state.declared = undefined;
  await using _screen = await render(
    <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
      <ProjectDefaultsSettings category="project" />
    </SettingsScopeProvider>,
    { router: "/settings/projects" },
  );
  await expect
    .element(page.getByRole("combobox", { name: "Default thread type" }))
    .toHaveTextContent("example/review/review");
  await userEvent.click(page.getByRole("button", { name: "Reset default thread type to default" }));
  expect(state.updateSettings).toHaveBeenCalledWith({ defaultThreadPolicySelection: null });
});
