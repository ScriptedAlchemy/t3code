import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { ReadAloudKeyDialog } from "../src/components/settings/ReadAloudKeyDialog";
import { ENVIRONMENT_ID, installFakeEnvironment, makeServerConfig } from "./fakeEnvironment";
import { render } from "./render";

it("allows a typed read-aloud key but hides references without providers:manage", async () => {
  using _environment = installFakeEnvironment([], {
    permissions: [AuthOrchestrationOperateScope, AuthSettingsWriteScope],
    cloudSpeechKeys: { openai: false, xai: false },
  });
  const config = makeServerConfig([], false, {
    secretProviders: {
      personal: { kind: "one_password", label: "Personal", config: { account: "personal" } },
    },
  });
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ReadAloudKeyDialog
        environment={{
          environmentId: ENVIRONMENT_ID,
          label: "Remote vault host",
          serverConfig: {
            ...config,
            featureFlags: { secretProviders: true },
            secretReferences: true,
          },
        }}
        provider="xai"
        active={false}
        onEnable={() => {}}
        close={() => {}}
      />
    </AppAtomRegistryProvider>,
  );
  await page.getByRole("textbox", { name: "xAI API key" }).fill("synthetic-typed-key");
  await expect.element(page.getByRole("button", { name: "Save and enable" })).toBeEnabled();
  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
});
