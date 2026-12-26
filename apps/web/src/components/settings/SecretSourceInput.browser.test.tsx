import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import { describe, expect, it, rs } from "@rstest/core";

import { render, type Screen } from "../../../test/render";
import { SecretSourceInput } from "./SecretSourceInput";
import { asLocator, typeKeys, pressKeys } from "../../../test/browserActions";

const personal = SecretProviderId.make("personal");
const work = SecretProviderId.make("work");
const definition = builtInSecretProviderDefinitions.definitions.find(
  ({ kind }) => kind === "one_password",
)!;
const { kind, invalidReferenceMessage, referencePlaceholder } = definition;
const sources = [
  { id: personal, kind, label: "Personal", invalidReferenceMessage, referencePlaceholder },
  { id: work, kind, label: "Work", invalidReferenceMessage, referencePlaceholder },
];

const reference = (screen: Screen) => screen.getByRole("textbox", { name: "API key reference" });

async function commitReference(screen: Screen, value: string) {
  await asLocator(reference(screen)).clear();
  await typeKeys(reference(screen), value);
  await pressKeys("{Enter}");
}

describe("SecretSourceInput", () => {
  it("rejects a reference 1Password cannot read", async () => {
    const onSecretChange = rs.fn();
    const onValidityChange = rs.fn();
    await using screen = await render(
      <>
        <p id="api-key-hint">Used for completions.</p>
        <SecretSourceInput
          aria-label="API key"
          aria-describedby="api-key-hint"
          value={{ provider: personal, reference: "op://Private/OpenAI/credential" }}
          sources={sources}
          onCommit={() => {}}
          onSecretChange={onSecretChange}
          onValidityChange={onValidityChange}
        />
      </>,
    );

    await commitReference(screen, "Private/OpenAI/credential");
    expect(onSecretChange).not.toHaveBeenCalled();
    expect(onValidityChange).toHaveBeenLastCalledWith(false);
    await expect.element(reference(screen)).toHaveAttribute("aria-invalid", "true");
    await expect.element(reference(screen)).toHaveValue("Private/OpenAI/credential");
    await expect
      .element(reference(screen))
      .toHaveAccessibleDescription(
        "Used for completions. Use a 1Password reference like op://vault/item/field.",
      );
    await expect
      .element(screen.getByRole("alert"))
      .toContainText("Use a 1Password reference like op://vault/item/field.");
    await commitReference(screen, "op://Private/OpenAI/replacement");
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
    expect(onSecretChange).toHaveBeenCalledExactlyOnceWith({
      provider: personal,
      reference: "op://Private/OpenAI/replacement",
    });
    await expect.element(reference(screen)).toHaveAccessibleDescription("Used for completions.");
  });
});
