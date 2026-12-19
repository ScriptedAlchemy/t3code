import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  WS_METHODS,
  SecretProviderId,
  type SecretProviderDescriptor,
  type SecretReference,
  type ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  configuredSecretSources,
  secretProviderCatalog,
} from "@t3tools/client-runtime/secret-request";
import { fixtureSecretDescriptor } from "@t3tools/secret-provider-fixture/release";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import * as Effect from "effect/Effect";
import { ENVIRONMENT_ID, answerRpc, installFakeEnvironment } from "./fakeEnvironment";
import { render } from "./render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useEnvironmentScope } from "~/state/session";
import { SecretProviderDialog } from "../src/components/settings/SecretProviderDialog";
import { SecretSourceInput } from "../src/components/settings/SecretSourceInput";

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
  await userEvent.click(page.getByRole("combobox", { name: "Secret provider type" }));
  await userEvent.click(page.getByRole("option", { name: "Fixture vault" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Name", exact: true }), "Work vault");
  await userEvent.fill(page.getByRole("textbox", { name: "Account", exact: true }), "work");
  await page.screenshot({ path: "__screenshots__/secret-provider-configured.png" });
  await userEvent.click(page.getByRole("button", { name: "Add provider", exact: true }));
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
    .toHaveTextContent("The provider was not saved. Check the settings and try again.");
  await userEvent.click(page.getByRole("button", { name: "Add provider", exact: true }));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  const id = SecretProviderId.make("work-vault");
  const saved = requests[1]?.secretProviders?.[id];
  if (!saved) throw new Error("expected the saved provider");
  const providers = { [id]: saved };
  await screen.rerender(settings(providers));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("combobox", { name: "API key source" }));
  await userEvent.click(page.getByRole("option", { name: "Work vault", exact: true }));
  const reference = screen.getByRole("textbox", { name: "API key reference" });
  await expect.element(reference).toHaveAttribute("placeholder", "fixture://api-token");
  await userEvent.fill(reference, "fixture://api-token");
  await userEvent.keyboard("{Enter}");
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
  await page.screenshot({ path: "__screenshots__/secret-provider-unavailable.png" });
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
  await userEvent.click(page.getByRole("combobox"));
  await userEvent.click(page.getByRole("option", { name: "Fixture vault" }));
  await expect
    .element(page.getByText("A synthetic account for the independent federation proof."))
    .toBeVisible();
});
