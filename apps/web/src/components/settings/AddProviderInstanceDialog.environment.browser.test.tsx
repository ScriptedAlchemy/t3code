import { EnvironmentId, ProviderDriverKind, type AcpRegistrySearchAgent } from "@t3tools/contracts";
import {
  getProviderPluginClients,
  initializeProviderPluginClients,
} from "@t3tools/client-runtime/provider-plugins";
import { page } from "@rstest/browser";
import { describe, expect, it, rs } from "@rstest/core";

import { act, render } from "../../../test/render";

const actions = rs.hoisted(() => ({
  toast: rs.fn(),
  onOpenChange: rs.fn(),
  canManageProviders: true,
}));
const settingsHooks = rs.hoisted(() => ({
  read: rs.fn(() => ({ providerInstances: {} })),
  mutate: rs.fn(),
  useMutation: rs.fn(),
}));
const preparedAgent = rs.hoisted((): AcpRegistrySearchAgent => ({
  id: "kilo",
  name: "Kilo Code",
  version: "4.2.0",
  description: "Kilo ACP agent",
  authors: ["Kilo"],
  license: "Apache-2.0",
  website: null,
  repository: null,
  icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
  distribution: "binary",
  integrity: "sha256",
}));

// The Add dialog captures its options at import time, as it does after plugin bootstrap.
rs.mock(import("./providerDriverMeta"), () => {
  const actual = actualProviderDriverMeta;
  const { ProviderDriverKind } = t3toolsContracts;
  const { makeProviderClientRegistry } = t3toolsProviderCoreClient;
  const Schema = effectSchema;
  return {
    ...actual,
    providerClients: makeProviderClientRegistry([
      ...actual.providerClients.definitions,
      {
        driverKind: ProviderDriverKind.make("federationFixture"),
        label: "Federation fixture",
        settingsSchema: Schema.Struct({
          endpoint: Schema.String.pipe(Schema.annotateKey({ title: "Endpoint" })),
        }),
        hasDefaultInstance: false,
        featured: false,
      },
    ]),
  };
});

rs.mock(import("@t3tools/client-runtime/state/runtime"), () => ({
  ...actualT3toolsClientRuntimeStateRuntime,
  squashAtomCommandFailure: () => new Error("The settings update failed."),
}));
rs.mock(import("../../hooks/useSettings"), () => ({
  ...actualHooksUseSettings,
  useEnvironmentSettings: settingsHooks.read as never,
  usePersistEnvironmentProviderInstanceMutation: settingsHooks.useMutation as never,
}));
rs.mock(import("../../state/session"), () => {
  const hasScope = (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" && scope === "providers:manage" && actions.canManageProviders;
  return {
    ...actualStateSession,
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});
rs.mock(import("../ui/toast"), () => {
  const actual = {
    ToastProvider: actualToastProvider,
    toastManager: actualToastManager,
    AnchoredToastProvider: actualAnchoredToastProvider,
    anchoredToastManager: actualAnchoredToastManager,
    stackedThreadToast: actualStackedThreadToast,
  };
  return { ...actual, toastManager: { ...actual.toastManager, add: actions.toast } };
});
rs.mock(import("./AcpRegistrySearchStep"), () => ({
  ...actualAcpRegistrySearchStep,
  AcpRegistrySearchStep: ((props: {
    onPrepared: (agent: AcpRegistrySearchAgent) => void;
    onManualConfiguration: () => void;
    onLocalConfiguration: () => void;
  }) => (
    <div>
      <button type="button" onClick={() => props.onPrepared(preparedAgent)}>
        Use Kilo Code
      </button>
      <button type="button" onClick={props.onManualConfiguration}>
        Enter registry agent
      </button>
      <button type="button" onClick={props.onLocalConfiguration}>
        Use local command
      </button>
    </div>
  )) as never,
}));
rs.mock(import("./ProviderWizardAuthenticationStep"), () => ({
  ...actualProviderWizardAuthenticationStep,
  ProviderWizardAuthenticationStep: (props: {
    environmentId: string;
    instanceId: string;
    onFinish: () => void;
  }) => (
    <section aria-label="Sign-in step">
      {props.environmentId}/{props.instanceId}
      <button type="button" onClick={props.onFinish}>
        Finish sign-in
      </button>
    </section>
  ),
}));

import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import * as actualProviderDriverMeta from "./providerDriverMeta" with { rstest: "importActual" };
import * as t3toolsContracts from "@t3tools/contracts" with { rstest: "importActual" };
import * as t3toolsProviderCoreClient from "@t3tools/provider-core/client" with {
  rstest: "importActual",
};
import * as effectSchema from "effect/Schema" with { rstest: "importActual" };
import * as actualT3toolsClientRuntimeStateRuntime from "@t3tools/client-runtime/state/runtime" with {
  rstest: "importActual",
};
import * as actualHooksUseSettings from "../../hooks/useSettings" with { rstest: "importActual" };
import * as actualStateSession from "../../state/session" with { rstest: "importActual" };
import {
  ToastProvider as actualToastProvider,
  toastManager as actualToastManager,
  AnchoredToastProvider as actualAnchoredToastProvider,
  anchoredToastManager as actualAnchoredToastManager,
  stackedThreadToast as actualStackedThreadToast,
} from "../ui/toast" with { rstest: "importActual" };
import * as actualAcpRegistrySearchStep from "./AcpRegistrySearchStep" with {
  rstest: "importActual",
};
import * as actualProviderWizardAuthenticationStep from "./ProviderWizardAuthenticationStep" with {
  rstest: "importActual",
};
import { asLocator } from "../../../test/browserActions";

const remoteEnvironmentId = EnvironmentId.make("remote-device");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const dialog = () => (
  <AddProviderInstanceDialog
    open
    environmentId={remoteEnvironmentId}
    environmentLabel="Remote device"
    onOpenChange={actions.onOpenChange}
  />
);
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
const click = (label: string) => act(async () => button(label).click());
const input = (selector: string) => {
  const found = document.querySelector<HTMLInputElement>(selector);
  expect(found, selector).not.toBeNull();
  return found!;
};
async function type(selector: string, value: string) {
  await asLocator(input(selector)).fill(value);
  await act(async () => input(selector).blur());
}
const signInStep = () => document.querySelector('[aria-label="Sign-in step"]');

function setup() {
  actions.canManageProviders = true;
  actions.toast.mockReset();
  actions.onOpenChange.mockReset();
  settingsHooks.read.mockReset().mockReturnValue({ providerInstances: {} });
  settingsHooks.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  settingsHooks.useMutation.mockReset().mockReturnValue(settingsHooks.mutate);
}

describe("AddProviderInstanceDialog environment routing", () => {
  it("creates an unknown provider using the settings in its contributed form", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Show more");
    const option = page.getByRole("radio", { name: "Federation fixture", exact: true });
    await expect.element(option).toBeVisible();
    await asLocator(option).click();
    await click("Next");
    await click("Next");
    const endpoint = page.getByRole("textbox", { name: "Endpoint", exact: true });
    await expect.element(endpoint).toBeVisible();
    await asLocator(endpoint).click();
    await asLocator(endpoint).fill("fixture://account");
    await page.keyboard.tab();
    await expect.element(endpoint).toHaveValue("fixture://account");
    const submit = page.getByRole("button", { name: "Add instance", exact: true });
    await expect.element(submit).toBeEnabled();
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "create",
        instance: expect.objectContaining({
          driver: "federationFixture",
          config: expect.objectContaining({ endpoint: "fixture://account" }),
        }),
      }),
    );
  });

  it("keeps other drivers available while a selected plugin awaits a compatible device", async () => {
    setup();
    const original = getProviderPluginClients();
    initializeProviderPluginClients([
      {
        pluginId: "t3/builtin",
        releaseId: "grok-build-v1",
        hostApiVersion: "1",
        driverKinds: [ProviderDriverKind.make("cursor")],
        available: true,
      },
    ]);
    try {
      await using _screen = await render(dialog());
      await expect
        .element(page.getByRole("radio", { name: "Grok Build", exact: true }))
        .not.toBeAttached();
      await expect.element(page.getByRole("radio", { name: "Codex", exact: true })).toBeVisible();
      await click("Configure manually");
      await click("Next");
      await click("Add instance");
      expect(settingsHooks.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "create",
          instance: expect.objectContaining({ driver: "codex" }),
        }),
      );
    } finally {
      initializeProviderPluginClients(original);
    }
  });

  it("chooses an unused identity for another account without replacing configured instances", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: { codex_2: { driver: "codex", enabled: false } },
    });
    await using _screen = await render(dialog());
    await click("Configure manually");
    await click("Next");
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "codex_3",
      instance: {
        driver: "codex",
        enabled: true,
        displayName: "Codex",
        config: { setupMode: "existing" },
      },
    });
  });

  it("awaits an atomic create before closing and retains prepared ACP metadata", async () => {
    setup();
    const mutation = deferred<{ readonly _tag: "Success"; readonly value: unknown }>();
    settingsHooks.mutate.mockReturnValueOnce(mutation.promise);
    await using _screen = await render(dialog());
    await click("Show more");
    await click("Use Kilo Code");

    expect(document.body.textContent).toContain("v4.2.0 · binary");
    await click("Continue to sign-in");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_kilo_code",
      instance: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        displayName: "Kilo Code",
        config: {
          agentId: "kilo",
          distribution: "auto",
          registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
        },
      },
    });
    expect(signInStep()).toBeNull();

    await act(async () => mutation.resolve({ _tag: "Success", value: {} }));
    expect(actions.onOpenChange).not.toHaveBeenCalled();
    expect(signInStep()?.textContent).toContain("remote-device/acpRegistry_kilo_code");
    expect(settingsHooks.mutate).toHaveBeenCalledTimes(1);
    await click("Finish sign-in");
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("creates a local command in the selected environment without a sign-in step", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Show more");
    await click("Use local command");
    await click("Next");
    expect(document.body.textContent).toContain("Executable is required.");
    expect(settingsHooks.mutate).not.toHaveBeenCalled();

    await type("#add-provider-acpRegistry-manual-commandPath", "dsh");
    const commandArgs = ["--profile", "acp", " literal $(value) ; ", ""];
    for (const [index, argument] of commandArgs.entries()) {
      await click("Add argument");
      if (argument) await type(`input[aria-label="Argument ${index + 1}"]`, argument);
    }
    await click("Add variable");
    await type('input[aria-label="Environment variable name 1"]', "DSH_PROFILE");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Mark environment variable DSH_PROFILE as sensitive"]',
        )!
        .click(),
    );
    await type('input[aria-label="Environment variable value 1"]', "work");
    await click("Next");
    await type("#add-provider-label", "Deepseek Harness");
    await click("Add instance");

    expect(settingsHooks.useMutation).toHaveBeenCalledWith(remoteEnvironmentId);
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_deepseek_harness",
      instance: {
        driver: "acpRegistry",
        enabled: true,
        displayName: "Deepseek Harness",
        config: { source: "local", commandPath: "dsh", commandArgs },
        environment: [
          expect.objectContaining({ name: "DSH_PROFILE", value: "work", sensitive: false }),
        ],
      },
    });
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
    expect(signInStep()).toBeNull();
  });
});
