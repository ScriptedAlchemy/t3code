import {
  EnvironmentId,
  SecretProviderId,
  type SecretProviderDescriptor,
  type SecretReference,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  configuredSecretSources,
  secretProviderCatalog,
} from "@t3tools/client-runtime/secret-request";
import { fixtureSecretDescriptor } from "@t3tools/secret-provider-fixture/release";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SecretProviderDialog } from "./SecretProviderDialog";
import { SecretSourceInput } from "./SecretSourceInput";

interface SaveRequest {
  readonly environmentId: string;
  readonly patch: ServerSettingsPatch;
  readonly callbacks: { readonly onSaved?: () => void; readonly onFailed?: () => void } | undefined;
}

const requests = vi.hoisted(() => [] as Array<SaveRequest>);
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useUpdateEnvironmentSettings: ((environmentId: string) =>
    (patch: ServerSettingsPatch, callbacks?: SaveRequest["callbacks"]) => {
      requests.push({ environmentId, patch, callbacks });
    }) as never,
}));

const environmentId = EnvironmentId.make("remote-vault-host");
const descriptor: SecretProviderDescriptor = { ...fixtureSecretDescriptor, available: true };
const catalog = [...secretProviderCatalog(undefined), descriptor];

function SettingsFlow(props: {
  readonly providers: ServerSettings["secretProviders"];
  readonly catalog: ReadonlyArray<SecretProviderDescriptor>;
}) {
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
      {editing ? (
        <SecretProviderDialog
          environmentId={environmentId}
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
  requests.length = 0;
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  await using screen = await render(<SettingsFlow providers={{}} catalog={catalog} />);
  await userEvent.click(page.getByRole("combobox", { name: "Secret provider type" }));
  await userEvent.click(page.getByRole("option", { name: "Fixture vault" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Name", exact: true }), "Work vault");
  await userEvent.fill(page.getByRole("textbox", { name: "Account", exact: true }), "work");
  await page.screenshot({ path: "__screenshots__/secret-provider-configured.png" });
  await userEvent.click(page.getByRole("button", { name: "Add provider", exact: true }));
  const first = requests[0];
  expect(first).toMatchObject({
    environmentId,
    patch: {
      secretProviders: {
        "work-vault": {
          kind: fixtureSecretDescriptor.kind,
          label: "Work vault",
          config: { account: "work" },
        },
      },
    },
  });
  if (!first) throw new Error("expected the provider save");
  await expect.element(page.getByRole("textbox", { name: "Account", exact: true })).toBeDisabled();
  await act(async () => first.callbacks?.onFailed?.());
  await expect
    .element(page.getByRole("textbox", { name: "Account", exact: true }))
    .toHaveValue("work");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The provider was not saved. Check the settings and try again.");
  await userEvent.click(page.getByRole("button", { name: "Add provider", exact: true }));
  const second = requests[1];
  if (!second) throw new Error("expected the retry");
  const id = SecretProviderId.make("work-vault");
  const saved = second.patch.secretProviders?.[id];
  if (!saved) throw new Error("expected the saved provider");
  const providers = { [id]: saved };
  await screen.rerender(<SettingsFlow providers={providers} catalog={catalog} />);
  await act(async () => second.callbacks?.onSaved?.());
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("combobox", { name: "API key source" }));
  await userEvent.click(page.getByRole("option", { name: "Work vault", exact: true }));
  const reference = screen.getByRole("textbox", { name: "API key reference" });
  await expect.element(reference).toHaveAttribute("placeholder", "fixture://api-token");
  await userEvent.fill(reference, "fixture://api-token");
  await userEvent.keyboard("{Enter}");
  await expect.element(reference).toHaveValue("fixture://api-token");
  await screen.rerender(
    <SettingsFlow
      providers={providers}
      catalog={catalog.map((entry) =>
        entry.kind === descriptor.kind ? { ...entry, available: false } : entry,
      )}
    />,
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
  await screen.rerender(<SettingsFlow providers={providers} catalog={catalog} />);
  await expect.element(reference).toBeEnabled();
  await expect.element(reference).toHaveValue("fixture://api-token");
});
