import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { SecretProviderDescriptor } from "@t3tools/contracts/secretProvider";
import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  configuredSecretSources,
  secretProviderCatalog,
} from "@t3tools/client-runtime/secret-request";
import { fixtureSecretDescriptor } from "@t3tools/secret-provider-fixture/release";
import { useState } from "react";
import { expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import * as Effect from "effect/Effect";
import {
  ENVIRONMENT_ID,
  answerRpc,
  installFakeEnvironment,
  makeServerConfig,
} from "./fakeEnvironment";
import { render } from "./render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useEnvironmentScope } from "~/state/session";
import { ReadAloudKeyDialog } from "../src/components/settings/ReadAloudKeyDialog";
import { SecretProviderDialog } from "../src/components/settings/SecretProviderDialog";
import { SecretSourceInput } from "../src/components/settings/SecretSourceInput";
import { pressKeys, asLocator } from "./browserActions";
import { commands } from "@rstest/browser";

const descriptor: SecretProviderDescriptor = { ...fixtureSecretDescriptor, available: true };
const catalog = [...secretProviderCatalog(undefined), descriptor];

function SettingsFlow(props: {
  readonly providers: ServerSettings["secretProviders"];
  readonly catalog: ReadonlyArray<SecretProviderDescriptor>;
}) {
  const canWrite = useEnvironmentScope(ENVIRONMENT_ID, AuthSettingsWriteScope);
  const canManage = useEnvironmentScope(ENVIRONMENT_ID, AuthProvidersManageScope);
  const [editing, setEditing] = useState(true);
  const [value, setValue] = useState<string | SecretReference>("");
  const sources = configuredSecretSources(
    props.providers,
    undefined,
    { secretProviderCatalog: props.catalog },
    { includeUnavailable: true },
  );
  return (
    <div className="mx-auto grid max-w-xl gap-4 p-8">
      <h1 className="text-lg font-semibold">Environment secrets</h1>
      <p>Remote vault host</p>
      <SecretSourceInput
        aria-label="API key"
        value={value}
        sources={sources}
        onCommit={setValue}
        onSecretChange={(next) => setValue(next ?? "")}
      />
      {editing && canWrite && canManage ? (
        <SecretProviderDialog
          environmentId={ENVIRONMENT_ID}
          environmentLabel="Remote vault host"
          existingIds={new Set(Object.keys(props.providers))}
          catalog={props.catalog}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </div>
  );
}

it("keeps a saved read-aloud reference until its vault returns", async () => {
  using _environment = installFakeEnvironment([], {
    cloudSpeechKeys: { openai: false, xai: true },
  });
  const config = makeServerConfig([], false, {
    cloudSpeechCredentials: { xai: { provider: "work", reference: "fixture://speech" } },
    secretProviders: {
      work: { kind: descriptor.kind, label: "Work vault", config: { account: "work" } },
      personal: { kind: "one_password", label: "Personal", config: { account: "personal" } },
    },
  });
  const dialog = (available: boolean) => (
    <AppAtomRegistryProvider>
      <ReadAloudKeyDialog
        environment={{
          environmentId: ENVIRONMENT_ID,
          label: "Remote vault host",
          serverConfig: {
            ...config,
            featureFlags: { secretProviders: true },
            secretReferences: true,
            secretProviderCatalog: [{ ...descriptor, available }],
          },
        }}
        provider="xai"
        active
        onEnable={() => {}}
        close={() => {}}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(dialog(false));
  const picker = page.getByRole("combobox", { name: "xAI API key source" });
  const input = page.getByRole("textbox", { name: "xAI API key reference" });
  const save = page.getByRole("button", { name: "Save key" });
  await picker.click();
  await expect
    .element(page.getByRole("option", { name: "Work vault (unavailable)" }))
    .toBeDisabled();
  await expect.element(page.getByRole("option", { name: "Personal (unavailable)" })).toBeDisabled();
  await pressKeys("{Escape}");
  await expect.element(input).toHaveValue("fixture://speech");
  await expect.element(input).toBeDisabled();
  await expect.element(save).toBeDisabled();
  await screen.rerender(dialog(true));
  await expect.element(input).toHaveValue("fixture://speech");
  await expect.element(save).toBeEnabled();
  await picker.click();
  await page.getByRole("option", { name: "Value", exact: true }).click();
  await picker.click();
  await page.getByRole("option", { name: "Work vault", exact: true }).click();
  await expect.element(input).toHaveAttribute("placeholder", "fixture://api-token");
  await input.fill("fixture://new-speech");
  await expect.element(save).toBeEnabled();
  await screen.rerender(dialog(false));
  await expect.element(input).toHaveValue("fixture://new-speech");
  await expect.element(save).toBeDisabled();
});

it("configures an independent vault, retains a failed save and preserves its reference when unavailable", async () => {
  using _environment = installFakeEnvironment([]);
  const requests: Array<ServerSettingsPatch> = [];
  const firstReply = Promise.withResolvers<void>();
  using _updateSettings = answerRpc(
    WS_METHODS.serverUpdateSettings,
    ({ patch }: { readonly patch: ServerSettingsPatch }) => {
      requests.push(patch);
      if (requests.length === 1) {
        return Effect.promise(() => firstReply.promise).pipe(
          Effect.andThen(
            Effect.fail(
              new ServerSettingsError({
                settingsPath: "fixture",
                operation: "write-secret-provider",
              }),
            ),
          ),
        );
      }
      return Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        secretProviders: {
          "work-vault": patch.secretProviders?.[SecretProviderId.make("work-vault")],
        },
      });
    },
  );
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const settings = (
    providers: ServerSettings["secretProviders"],
    currentCatalog: ReadonlyArray<SecretProviderDescriptor> = catalog,
  ) => (
    <AppAtomRegistryProvider>
      <SettingsFlow providers={providers} catalog={currentCatalog} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(settings({}));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("combobox", { name: "Secret provider type" }).click();
  await page.getByRole("option", { name: "Fixture vault" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Work vault");
  await page.getByRole("textbox", { name: "Account", exact: true }).fill("work");
  await commands.screenshot({ path: "__screenshots__/secret-provider-configured.png" });
  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  await expect
    .poll(() => requests[0])
    .toMatchObject({
      secretProviders: {
        "work-vault": {
          kind: fixtureSecretDescriptor.kind,
          label: "Work vault",
          config: { account: "work" },
        },
      },
    });
  await expect.element(page.getByRole("textbox", { name: "Account", exact: true })).toBeDisabled();
  firstReply.resolve();
  await expect
    .element(page.getByRole("textbox", { name: "Account", exact: true }))
    .toHaveValue("work");
  await expect
    .element(page.getByRole("alert"))
    .toContainText("The provider was not saved. Check the settings and try again.");
  await page.getByRole("button", { name: "Add provider", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  const id = SecretProviderId.make("work-vault");
  const saved = requests[1]?.secretProviders?.[id];
  if (!saved) throw new Error("expected the saved provider");
  const providers = { [id]: saved };
  await screen.rerender(settings(providers));
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  await screen.getByRole("combobox", { name: "API key source" }).click();
  await page.getByRole("option", { name: "Work vault", exact: true }).click();
  const reference = screen.getByRole("textbox", { name: "API key reference" });
  await expect.element(reference).toHaveAttribute("placeholder", "fixture://api-token");
  await asLocator(reference).fill("fixture://api-token");
  await pressKeys("{Enter}");
  await expect.element(reference).toHaveValue("fixture://api-token");
  await screen.rerender(
    settings(
      providers,
      catalog.map((entry) =>
        entry.kind === descriptor.kind ? { ...entry, available: false } : entry,
      ),
    ),
  );
  await expect.element(reference).toHaveValue("fixture://api-token");
  await expect.element(reference).toBeDisabled();
  await expect
    .element(
      screen.getByText("This secret provider is unavailable. The saved reference is retained."),
    )
    .toBeVisible();
  await commands.screenshot({ path: "__screenshots__/secret-provider-unavailable.png" });
  expect(requests).toHaveLength(2);
  await screen.rerender(settings(providers));
  await expect.element(reference).toBeEnabled();
  await expect.element(reference).toHaveValue("fixture://api-token");
});

it("translates known provider field copy and keeps a plugin's own English", async () => {
  using _environment = installFakeEnvironment([]);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <SettingsFlow providers={{}} catalog={catalog} />
    </AppAtomRegistryProvider>,
    { locale: "de" },
  );
  await expect.element(page.getByRole("textbox", { name: "Konto", exact: true })).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Das Konto-Kürzel, die Anmeldeadresse ohne https:// oder die ID, die op account list anzeigt.",
      ),
    )
    .toBeVisible();
  await page.getByRole("combobox").click();
  await page.getByRole("option", { name: "Fixture vault" }).click();
  await expect
    .element(page.getByText("A synthetic account for the independent federation proof."))
    .toBeVisible();
});
