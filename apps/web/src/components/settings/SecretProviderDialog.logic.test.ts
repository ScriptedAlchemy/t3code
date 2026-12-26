import type { SecretProviderDescriptor } from "@t3tools/contracts/secretProvider";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { secretProviderCatalog } from "@t3tools/client-runtime/secret-request";
import * as Result from "effect/Result";
import { describe, expect, it } from "@rstest/core";

import { draftFromSecretProvider, secretProviderFromDraft } from "./SecretProviderDialog.logic";

const catalog = secretProviderCatalog(undefined);

describe("secretProviderFromDraft", () => {
  it("adds a provider keyed by its name and reports every field that blocks it", () => {
    expect(
      secretProviderFromDraft(
        { name: "  1Password!  ", kind: "one_password", fields: { account: "my.1password.com" } },
        new Set(),
        {
          mode: "add",
        },
        catalog,
      ),
    ).toEqual(
      Result.succeed({
        id: "1password",
        config: {
          kind: "one_password",
          label: "1Password!",
          config: { account: "my.1password.com" },
        },
      }),
    );

    const blocked = secretProviderFromDraft(
      { name: "1Password", kind: "one_password", fields: { account: "--help" } },
      new Set(["1password"]),
      { mode: "add" },
      catalog,
    );
    expect(Result.isFailure(blocked) && blocked.failure).toMatchObject({
      name: expect.any(String),
      fields: { account: expect.any(String) },
    });
  });

  it("keeps the id when an edit renames the provider", () => {
    const id = SecretProviderId.make("personal");
    const result = secretProviderFromDraft(
      { name: "Personal (team)", kind: "one_password", fields: { account: "team.1password.com" } },
      new Set(["personal"]),
      { mode: "edit", id, kind: "one_password" },
      catalog,
    );
    expect(Result.isSuccess(result) && result.success).toEqual({
      id,
      config: {
        kind: "one_password",
        label: "Personal (team)",
        config: { account: "team.1password.com" },
      },
    });
  });

  it("edits only declared public fields and refuses unavailable or changed provider ownership", () => {
    const descriptor: SecretProviderDescriptor = {
      kind: SecretProviderKind.make("independent_vault"),
      label: "Independent vault",
      available: true,
      referencePlaceholder: "vault://item",
      invalidReferenceMessage: "Choose an item.",
      configFields: [
        { key: "account", label: "Account", required: true, maxLength: 32 },
        { key: "region", label: "Region", required: false, maxLength: 32 },
      ],
    };
    const saved = {
      kind: descriptor.kind,
      label: "Work vault",
      config: { account: "team", region: "west", privateToken: "must-never-enter-the-draft" },
    };
    const draft = draftFromSecretProvider(saved, descriptor);
    expect(draft.fields).toEqual({ account: "team", region: "west" });
    const target = { mode: "edit", id: SecretProviderId.make("work"), kind: saved.kind } as const;
    const edited = { ...draft, fields: { account: "other", region: "", privateToken: "ignored" } };
    expect(secretProviderFromDraft(edited, new Set(["work"]), target, [descriptor])).toEqual(
      Result.succeed({
        id: "work",
        config: { kind: descriptor.kind, label: "Work vault", config: { account: "other" } },
      }),
    );
    expect(
      Result.isFailure(
        secretProviderFromDraft(draft, new Set(), target, [{ ...descriptor, available: false }]),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        secretProviderFromDraft(draft, new Set(), { ...target, kind: "other_vault" }, [descriptor]),
      ),
    ).toBe(true);
  });
});
