import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { mSource, type Msg } from "gt-react";

import {
  filterAvailableSettingsSearchItems,
  getSettingsSearchTargetScope,
  getToolsSettingsEnvironments,
  isSettingsSearchScopeAvailable,
  searchSettings,
  settingsNavGroups,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
  type SettingsSearchItem,
} from "./settingsSearch";

const ITEMS: ReadonlyArray<SettingsSearchItem> = [
  {
    id: "word-wrap",
    title: "Word wrap",
    to: "/settings/general",
    searchTerms: ["long lines in code previews"],
  },
  {
    id: "network-access",
    title: "Network access",
    to: "/settings/access",
    searchTerms: ["remote pairing backend"],
  },
  {
    id: "providers",
    title: "Providers",
    to: "/settings/providers",
    searchTerms: ["claude codex agents"],
  },
  {
    id: "provider-updates",
    title: "Update checks",
    to: "/settings/general",
  },
  {
    id: "automatic-updates",
    title: "Automatic updates",
    to: "/settings/general",
  },
];

describe("searchSettings", () => {
  it("matches titles, sections, and remembered setting details", () => {
    expect(searchSettings("word", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    expect(searchSettings("network", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("sharing", ITEMS).map((item) => item.id)).toEqual(["network-access"]);
    expect(searchSettings("claude", ITEMS).map((item) => item.id)).toEqual(["providers"]);
    expect(searchSettings("long lines", ITEMS).map((item) => item.id)).toEqual(["word-wrap"]);
    const spanish = (message: string | Msg) =>
      message === "Word wrap" ? "Ajuste de línea" : mSource(message);
    expect(searchSettings("ajuste", ITEMS, spanish).map((item) => item.id)).toEqual(["word-wrap"]);
    const sourceControlItems: ReadonlyArray<SettingsSearchItem> = [
      { id: "commit-style", title: "Commit style", to: "/settings/source-control" },
    ];
    for (const [section, nav] of [
      ["Versionshantering och ärenden", "Versioner och ärenden"],
      ["Page title", "Navigation: localized suffix"],
    ] as const) {
      const translate = (message: string | Msg) =>
        message === SETTINGS_NAV_LABELS["/settings/source-control"]
          ? nav
          : message === SETTINGS_SECTION_LABELS["/settings/source-control"]
            ? section
            : mSource(message);
      for (const query of [section, nav]) {
        expect(
          searchSettings(query, sourceControlItems, translate).map((item) => item.id),
          query,
        ).toEqual(["commit-style"]);
      }
    }
    for (const query of ["fallback", "fallback agent", "fallback model"]) {
      expect(searchSettings(query)[0]).toMatchObject({
        id: "fallback-model",
        to: "/settings/threads",
        scope: "environment-defaults",
      });
    }
  });

  it("makes only the Tools sections this connection can use discoverable", () => {
    const mac = EnvironmentId.make("mac");
    const other = EnvironmentId.make("other");
    const host = (
      environmentId: EnvironmentId,
      peekabooAccess: boolean,
      featureCompanionManagement: boolean,
      mcpGatewayEnabled = false,
    ) => ({
      environmentId,
      connection: { phase: "connected" as const },
      serverConfig: {
        environment: { capabilities: { peekabooAccess, featureCompanionManagement } },
        settings: { ...DEFAULT_SERVER_SETTINGS, mcpGatewayEnabled },
      },
    });
    const sections = (tools: ReturnType<typeof getToolsSettingsEnvironments>) => {
      const items = filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment: true,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
        tools,
      });
      const nav = settingsNavGroups(false, items).flatMap((group) => group.paths);
      const ids = searchSettings("tools", items)
        .filter((item) => item.to === "/settings/tools")
        .map((item) => item.id);
      expect(nav.includes("/settings/tools")).toBe(ids.length > 0);
      for (const id of ids) {
        const scope = getSettingsSearchTargetScope(id)!.scope;
        expect(isSettingsSearchScopeAvailable(scope, "environment")).toBe(true);
        expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(false);
        expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(false);
      }
      return ids.sort();
    };
    const writable = new Set([mac]);
    const both = host(mac, true, true);
    const forMac = (environment: ReturnType<typeof host>) =>
      sections(getToolsSettingsEnvironments([environment], writable, []));
    expect(forMac(both)).toEqual(["feature-companions", "peekaboo-access"]);
    expect(forMac(host(mac, true, false))).toEqual(["peekaboo-access"]);
    expect(forMac(host(mac, false, true))).toEqual(["feature-companions"]);
    expect(forMac(host(mac, false, false, true))).toEqual(["mcp-servers"]);
    const plain = host(mac, false, false);
    expect(forMac(plain)).toEqual([]);
    expect(
      forMac({
        ...plain,
        serverConfig: {
          ...plain.serverConfig,
          settings: { ...plain.serverConfig.settings, disabledAgentMcpServers: ["agent"] },
        },
      }),
    ).toEqual(["mcp-servers"]);
    const projectId = ProjectId.make("project");
    const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
    const projectServer = {
      ...plain,
      serverConfig: {
        ...plain.serverConfig,
        settings: {
          ...plain.serverConfig.settings,
          projectSettingsOverrides: {
            [projectId]: { mcpServers: { tracker: { enabled: false, transport } } },
          },
        },
      },
    };
    expect(forMac(projectServer)).toEqual(["mcp-servers"]);
    expect(
      forMac({
        ...plain,
        serverConfig: {
          ...plain.serverConfig,
          settings: {
            ...plain.serverConfig.settings,
            projectSettingsOverrides: {
              [projectId]: { mcpServers: { inherited: { enabled: false } } },
            },
          },
        },
      }),
    ).toEqual([]);
    const approvals = {
      ...both,
      serverConfig: {
        ...both.serverConfig,
        settings: {
          ...both.serverConfig.settings,
          codexMcpToolApprovals: [
            {
              projectId,
              instanceId: ProviderInstanceId.make("codex"),
              server: "t3-code" as const,
              tool: "read",
            },
          ],
        },
      },
    };
    expect(sections(getToolsSettingsEnvironments([approvals], new Set(), []))).toEqual([
      "mcp-servers",
    ]);
    expect(sections(getToolsSettingsEnvironments([both], new Set(), []))).toEqual([]);
    expect(
      sections(
        getToolsSettingsEnvironments([{ ...both, connection: { phase: "offline" } }], writable, []),
      ),
    ).toEqual([]);
    const mixed = getToolsSettingsEnvironments(
      [host(other, true, true), host(mac, false, true)],
      writable,
      [{ environmentId: other }],
    );
    expect(sections(mixed)).toEqual(["feature-companions", "mcp-servers"]);
    expect(mixed.get("feature-companions")).toEqual([mac]);
    expect(mixed.get("mcp-servers")).toEqual([other]);
  });

  it("finds settings by the section heading they sit under", () => {
    const ids = (query: string) => searchSettings(query).map((item) => item.id);
    expect(ids("creation")).toEqual(
      expect.arrayContaining([
        "storage-worktrees-location",
        "worktree-submodules",
        "start-from-origin",
      ]),
    );
    expect(ids("confirmations")).toEqual(
      expect.arrayContaining(["unpin-confirmation", "terminal-close-confirmation"]),
    );
  });

  it("matches query words across fields and ranks the strongest result first", () => {
    expect(searchSettings("pairing remote", ITEMS).map((item) => item.id)).toEqual([
      "network-access",
    ]);
    expect(
      searchSettings("remote pairing")
        .slice(0, 2)
        .map((item) => item.id),
    ).toEqual(["network-access", "connections-environment"]);
  });

  it("hides settings whose controls are unavailable", () => {
    const available = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: false,
      hasProviderSettingsEnvironment: false,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
    });

    const gatedIds = new Set<string>([
      "follow-change-request-templates",
      "git-fetch-interval",
      "network-access",
      "publish-agent-activity",
      "provider-health-check-interval",
      "source-control-writer-model",
      "review-guide-model",
      "review-guide-instructions",
      "source-control-writing-style",
      "t3-connect",
      "hold-webhooks-while-offline",
      "tailscale-https",
      "wsl-backend",
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "days-before-auto-settle",
      "linked-environments",
      "agent-feedback",
    ]);
    expect(available.map((item) => item.id).filter((id) => gatedIds.has(id))).toEqual([]);
  });

  it("finds keybinding commands by label, command id, and default key", () => {
    expect(searchSettings("toggle sidebar")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("sidebar.toggle")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("mod+b")[0]?.id).toBe("keybinding-sidebar.toggle");
    expect(searchSettings("copy link")[0]).toMatchObject({
      id: "keybinding-thread.copyReference",
      to: "/settings/keybindings",
    });
  });

  it("opens Labs search results under All environments", () => {
    const labsItems = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: true,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: true,
      isWslSettingsRowVisible: true,
      hasThreadAutoSettlement: true,
      hasPrimaryEnvironment: true,
      managedTunnelActive: true,
      hasPeerLinkHost: true,
      hasFastWorktreeCheckoutEnvironment: true,
      hasAgentFeedbackEnvironment: true,
      hasTextGeneratorsEnvironment: true,
      hasSecretProvidersEnvironment: true,
    }).filter((item) => item.to === "/settings/labs");

    const blockedInAllScope = labsItems
      .filter(
        (item) =>
          !isSettingsSearchScopeAvailable(getSettingsSearchTargetScope(item.id)!.scope, "all"),
      )
      .map((item) => item.id);

    expect(blockedInAllScope).toEqual([
      "blind-model-evaluations",
      "model-evaluation-judge",
      "auto-code-index",
      "worktree-fast-checkout",
      "external-history",
    ]);
    expect(labsItems.some((item) => item.id === "thread-groups")).toBe(true);
  });

  it("opens commit and pull request writing targets from project and checkout scopes", () => {
    for (const id of ["source-control-writing-style", "follow-change-request-templates"]) {
      const scope = getSettingsSearchTargetScope(id)!.scope;
      expect(isSettingsSearchScopeAvailable(scope, "project")).toBe(true);
      expect(isSettingsSearchScopeAvailable(scope, "checkout")).toBe(true);
    }
  });
});
