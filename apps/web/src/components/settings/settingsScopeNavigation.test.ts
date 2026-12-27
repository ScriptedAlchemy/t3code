import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  type ParsedLocation,
} from "@tanstack/react-router";
import { describe, expect, it } from "@rstest/core";
import {
  redirectSettingsEntry,
  retainSettingsScope,
  shouldShowSettingsReconnect,
  validateSettingsRouteSearch,
} from "./settingsScopeNavigation";

import { resolveSettingsScope } from "./settingsScope";
import { selectSingleEnvironmentScope } from "./settingsScopeAxis";
import { getToolsSettingsEnvironments } from "./settingsSearch";
import { Route as ProvidersRoute } from "../../routes/_chat.settings.providers";
import { validateScheduledTasksSearch } from "./scheduledTasksSettings.logic";

const checkoutSearch = {
  project: "repository:t3code",
  machine: "remote-server",
  checkout: "remote-server:/home/user/T3 Code",
};

function createSettingsRouter(initialEntry = "/settings/general") {
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
    beforeLoad: ({ location }) => {
      if (location.pathname === "/settings") {
        throw redirect({ to: "/settings/general", replace: true });
      }
    },
  });
  const general = createRoute({ getParentRoute: () => settings, path: "general" });
  const tools = createRoute({ getParentRoute: () => settings, path: "tools" });
  const projects = createRoute({ getParentRoute: () => settings, path: "projects" });
  const integrations = createRoute({ getParentRoute: () => settings, path: "integrations" });
  const sourceControl = createRoute({ getParentRoute: () => settings, path: "source-control" });
  const providers = createRoute({
    getParentRoute: () => settings,
    path: "providers",
    validateSearch: ProvidersRoute.options.validateSearch,
  });
  const scheduledTasks = createRoute({
    getParentRoute: () => settings,
    path: "scheduled-tasks",
    validateSearch: validateScheduledTasksSearch,
  });
  const legacyProject = createRoute({
    getParentRoute: () => root,
    path: "projects/$projectKey",
    beforeLoad: ({ params }) => {
      throw redirect({
        to: "/settings/projects",
        search: { project: params.projectKey, machine: undefined },
        replace: true,
      });
    },
  });
  return createRouter({
    routeTree: root.addChildren([
      settings.addChildren([
        general,
        tools,
        projects,
        integrations,
        sourceControl,
        providers,
        scheduledTasks,
      ]),
      legacyProject,
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

describe("settings scope navigation", () => {
  it.each([
    ["/settings", "/settings/general"],
    ["/settings/", "/settings/general"],
    ["/settings/integrations/", "/settings/browser"],
  ])("redirects %s to %s", (pathname, to) => {
    const location = { pathname, hash: "" } as ParsedLocation;
    expect(() => redirectSettingsEntry({ location })).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to }) }),
    );
  });

  it.each([
    ["/settings/tools", "feature-companions", "/settings/plugins", undefined],
    ["/settings/providers", "provider-plugins", "/settings/plugins", undefined],
    ["/settings/labs", "zack", "/settings/plugins", undefined],
    ["/settings/labs", "model-evaluations", "/settings/plugins", undefined],
    ["/settings/labs", "plugin-model-use", "/settings/plugins", undefined],
    ["/settings/labs", "context-restart", "/settings/plugins", undefined],
    ["/settings/tools", "peekaboo-access", "/settings/plugins/$", { _splat: "t3/peekaboo" }],
  ])("sends the old plugin link %s#%s to %s", (pathname, hash, to, params) => {
    const location = { pathname, hash } as ParsedLocation;
    expect(() => redirectSettingsEntry({ location })).toThrow(
      expect.objectContaining({
        options: expect.objectContaining({ to, ...(params && { params }) }),
      }),
    );
  });

  it.each(["mcp-servers"])(
    "offers connected machines for #%s with an explicit or implicit offline selection",
    async (hash) => {
      const offline = EnvironmentId.make("offline");
      const mac = EnvironmentId.make("mac");
      const serverConfig = {
        environment: { capabilities: {} },
      };
      const machines = [
        {
          environmentId: offline,
          label: "Offline",
          connection: { phase: "offline" },
          serverConfig,
        },
        { environmentId: mac, label: "Mac", connection: { phase: "connected" }, serverConfig },
      ] as const;
      const tools = getToolsSettingsEnvironments(machines, new Set([offline, mac]));
      for (const [search, primary] of [
        [{ machine: offline }, mac],
        [{}, offline],
      ] as const) {
        const router = createSettingsRouter();
        await router.navigate({ to: "/settings/general", search });
        await router.navigate({ to: "/settings/tools", hash });
        const location = router.state.location;
        const selected = selectSingleEnvironmentScope(
          location.search,
          resolveSettingsScope(location.search, [], machines),
          machines,
          primary,
        );
        const scope = resolveSettingsScope(selected, [], machines);
        expect(scope.environmentIds).toEqual([offline]);
        expect(shouldShowSettingsReconnect(location.pathname, scope, 0)).toBe(false);
        expect(tools.get(location.hash)).toEqual([mac]);
        expect(shouldShowSettingsReconnect("/settings/providers", scope, 0)).toBe(true);
      }
    },
  );

  it("sends a root settings link to the page that holds its anchor", async () => {
    const root = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => root,
      path: "settings",
      beforeLoad: redirectSettingsEntry,
    });
    const router = createRouter({
      routeTree: root.addChildren([
        settings.addChildren(
          ["general", "access"].map((path) =>
            createRoute({ getParentRoute: () => settings, path }),
          ),
        ),
      ]),
      history: createMemoryHistory({ initialEntries: ["/settings/access"] }),
    });
    await router.navigate({ href: "/settings#authorized-clients" });
    expect(router.state.redirect?.options.href).toBe("/settings/general#authorized-clients");
    await router.navigate({ href: "/settings/general#authorized-clients" });
    expect(router.state.redirect?.options.href).toBe("/settings/access#authorized-clients");
  });

  it("clears a checkout when selecting all environments and all projects", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch, hash: "old-setting" });
    await router.navigate({
      to: "/settings/general",
      search: { project: undefined, machine: undefined, checkout: undefined },
      hash: "",
    });
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.hash).toBe("");
  });

  it("preserves the checkout through category and settings-search navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch, hash: "new-threads" });
    await router.navigate({ to: "/settings/integrations", hash: "", replace: true });
    expect(router.state.location.search).toEqual(checkoutSearch);
    expect(router.state.location.hash).toBe("");
    await router.navigate({ to: "/settings/source-control", hash: "source-control-writing-style" });
    expect(router.state.location.search).toEqual(checkoutSearch);
    expect(router.state.location.hash).toBe("source-control-writing-style");
    await router.navigate({ to: "/settings/projects", hash: "project-defaults" });
    expect(router.state.location.search).toEqual(checkoutSearch);
  });

  it.each(["/settings/scheduled-tasks"] as const)(
    "keeps %s when regrouping or selecting a target from the shared settings layout",
    async (to) => {
      const router = createSettingsRouter();
      await router.navigate({ to, search: checkoutSearch });

      const regroupedCheckout = { ...checkoutSearch, project: "separate:t3code" };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => regroupedCheckout,
        replace: true,
        hashScrollIntoView: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(regroupedCheckout);
      expect(router.state.redirect).toBeUndefined();

      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => ({ machine: "another-server" }),
        hash: "",
        resetScroll: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual({ machine: "another-server" });
      expect(router.state.location.hash).toBe("");

      const selectedCheckout = {
        project: "another-project",
        machine: "another-server",
        checkout: "another-server:/home/user/Another checkout",
      };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => selectedCheckout,
        hash: "requested-setting",
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(selectedCheckout);
      expect(router.state.location.hash).toBe("requested-setting");
    },
  );

  it("honors an explicit provider environment and drops its instance on category navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch });
    await router.navigate({
      to: "/settings/providers",
      search: {
        environmentId: EnvironmentId.make("provider-server"),
        instanceId: ProviderInstanceId.make("codex-work"),
      },
    });
    expect(router.state.location.search).toEqual({
      machine: "provider-server",
      environmentId: "provider-server",
      instanceId: "codex-work",
    });
    await router.navigate({ to: "/settings/general", hash: "" });
    expect(router.state.location.search).toEqual({ machine: "provider-server" });
  });
});

describe("scheduled task scope navigation", () => {
  it("opens a task link on its owning environment, then clears the task when changing filters", async () => {
    const router = createSettingsRouter();
    await router.navigate({
      to: "/settings/scheduled-tasks",
      search: {
        environmentId: EnvironmentId.make("remote-server"),
        taskId: ScheduledTaskId.make("task-1"),
      },
    });
    expect(router.state.matches.at(-1)?.search).toEqual({
      machine: "remote-server",
      environmentId: "remote-server",
      taskId: "task-1",
    });
    await router.navigate({
      from: "/settings",
      to: router.state.location.pathname,
      search: () => ({ machine: undefined, project: undefined, checkout: undefined }),
    });
    expect(router.state.matches.at(-1)?.search).toEqual({});
  });
});
