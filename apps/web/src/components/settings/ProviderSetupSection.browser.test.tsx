import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";

import { describe, expect, it, rs } from "@rstest/core";

import { act, render, type Screen } from "../../../test/render";

const setup = rs.hoisted(() => ({
  auth: null as ProviderAuthState | null,
  installation: null as ProviderInstallState | null,
  authState: rs.fn(() => "auth"),
  installState: rs.fn(() => "installation"),
  startAuth: rs.fn(),
  completeAuth: rs.fn(),
  respondAuth: rs.fn(),
  cancelAuth: rs.fn(),
  logoutAuth: rs.fn(),
  startInstall: rs.fn(),
  cancelInstall: rs.fn(),
  removeInstall: rs.fn(),
  confirm: rs.fn(),
}));

rs.mock(import("../../state/server"), () => {
  const actual = rs.requireActual<typeof import("../../state/server")>("../../state/server");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: setup.authState as never,
      providerInstallState: setup.installState as never,
      startProviderAuth: setup.startAuth as never,
      completeProviderAuth: setup.completeAuth as never,
      respondProviderAuth: setup.respondAuth as never,
      cancelProviderAuth: setup.cancelAuth as never,
      logoutProviderAuth: setup.logoutAuth as never,
      startProviderInstall: setup.startInstall as never,
      cancelProviderInstall: setup.cancelInstall as never,
      removeProviderInstallation: setup.removeInstall as never,
    },
  };
});
rs.mock(import("../../state/use-atom-command"), () => ({
  ...rs.requireActual<typeof import("../../state/use-atom-command")>(
    "../../state/use-atom-command",
  ),
  useAtomCommand: ((command: unknown) => command) as never,
}));
const queryListeners = rs.hoisted(() => new Set<() => void>());
rs.mock(import("../../state/query"), () => {
  const { useSyncExternalStore } = rs.requireActual<typeof import("react")>("react");
  const subscribe = (listener: () => void) => {
    queryListeners.add(listener);
    return () => queryListeners.delete(listener);
  };
  return {
    ...rs.requireActual<typeof import("../../state/query")>("../../state/query"),
    useEnvironmentQuery: ((atom: string) => ({
      data: useSyncExternalStore(subscribe, () =>
        atom === "auth" ? setup.auth : setup.installation,
      ),
      error: null,
      isPending: false,
      refresh: rs.fn(),
    })) as never,
  };
});
const publish = () =>
  act(async () => {
    for (const listener of queryListeners) listener();
  });
rs.mock(import("../../localApi"), () => ({
  ...rs.requireActual<typeof import("../../localApi")>("../../localApi"),
  ensureLocalApi: () => ({ dialogs: { confirm: setup.confirm } }) as never,
}));

import { CodexManagedRuntimeFields } from "./CodexSetupSection";
import { ProviderSetupSection } from "./ProviderSetupSection";

import { asLocator } from "../../../test/browserActions";

const environmentId = EnvironmentId.make("remote-google");
const instanceId = ProviderInstanceId.make("antigravity_work");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("antigravity"),
  installed: true,
  enabled: true,
  version: "test-version",
  status: "error",
  auth: { status: "unauthenticated" },
  checkedAt: "2026-09-02T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
  setup: { canAuthenticate: true, canInstall: true },
};

function authState(patch: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId,
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=test-only",
    expiresAt: "2026-09-02T00:05:00.000Z",
    message: null,
    ...patch,
  };
}

interface SectionOptions {
  readOnly?: boolean;
  provider?: ServerProvider;
  enabled?: boolean;
  binaryPath?: string;
}

function section(options: SectionOptions = {}) {
  return (
    <ProviderSetupSection
      environmentId={environmentId}
      environmentLabel="Remote Google device"
      instanceId={instanceId}
      provider={options.provider ?? provider}
      binaryPath={options.binaryPath}
      enabled={options.enabled ?? true}
      readOnly={options.readOnly ?? false}
      onEnable={rs.fn()}
      displayName="Antigravity"
      managedRuntime
    />
  );
}

function withQueries(screen: Screen) {
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (element) => element.textContent === label || element.getAttribute("aria-label") === label,
    ) ?? null;
  return Object.assign(screen, {
    button,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).not.toBeNull();
      expect(target!.disabled, `${label} disabled`).toBe(false);
      await act(async () => target!.click());
    },
    occurrences: (text: string) => (container.textContent ?? "").split(text).length - 1,
    callbackInput: () =>
      container.querySelector<HTMLInputElement>(`[id="provider-callback-${instanceId}"]`)!,
  });
}

async function renderSetup(options: SectionOptions = {}) {
  return withQueries(await render(section(options)));
}

function resetSetup() {
  rs.clearAllMocks();
  setup.auth = authState();
  setup.installation = {
    driver: ProviderDriverKind.make("antigravity"),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  };
  for (const command of [
    setup.startAuth,
    setup.completeAuth,
    setup.cancelAuth,
    setup.logoutAuth,
    setup.startInstall,
    setup.cancelInstall,
    setup.removeInstall,
  ]) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  setup.confirm.mockReset().mockResolvedValue(false);
}

describe("Antigravity setup", () => {
  it("waits for verified auth after submitting a callback to the selected environment", async () => {
    resetSetup();
    const callbackUrl = "http://127.0.0.1:5555/?state=test-only&code=test-only";
    await using screen = await renderSetup();
    await asLocator(screen.callbackInput()).fill(callbackUrl);
    await screen.click("Continue");

    expect(setup.completeAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, flowId: "flow-1", callbackUrl },
    });
    expect(screen.occurrences("Signed in.")).toBe(0);
    expect(screen.callbackInput().value).toBe("");

    setup.auth = authState({ phase: "verifying", authorizationUrl: null });
    await publish();
    expect(screen.occurrences("Signed in.")).toBe(0);
    setup.auth = authState({ phase: "succeeded", authorizationUrl: null });
    await screen.rerender(
      section({
        provider: { ...provider, status: "ready", auth: { status: "authenticated" } },
      }),
    );
    expect(screen.occurrences("Signed in.")).toBe(1);
  });
});

const nativeInstanceId = ProviderInstanceId.make("codex_personal");
const codexProvider: ServerProvider = {
  ...provider,
  instanceId: nativeInstanceId,
  driver: ProviderDriverKind.make("codex"),
};
const codexInstallation: ProviderInstallState = {
  driver: ProviderDriverKind.make("codex"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

describe("Codex runtime path", () => {
  const binaryPathInput = (screen: Screen) =>
    screen.container.querySelector<HTMLInputElement>('[aria-label="Codex binary path"]');

  function prepareRuntimePath() {
    resetSetup();
    setup.installation = {
      ...codexInstallation,
      phase: "succeeded",
      version: "0.156.1",
      installedVersion: "0.156.1",
      executablePath: "/managed/codex/bin/codex",
      canRemove: true,
    };
  }

  it("uses the installation path for managed Codex accounts", async () => {
    prepareRuntimePath();
    await using screen = await render(
      <CodexManagedRuntimeFields
        environmentId={environmentId}
        instanceId={nativeInstanceId}
        provider={codexProvider}
      />,
    );
    expect(binaryPathInput(screen)?.value).toBe("/managed/codex/bin/codex");
  });
});
