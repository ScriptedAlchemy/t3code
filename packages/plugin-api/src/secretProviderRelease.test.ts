import { describe, expect, it } from "vite-plus/test";
import { SecretProviderKind } from "@t3tools/contracts";

import {
  decodeSecretProviderPluginSelection,
  planSecretProviderOwnership,
  type SecretProviderPluginSelection,
} from "./secretProviderRelease.ts";
import { secretProviderHostCompatibility } from "./secretProviderSharing.ts";

const kind = SecretProviderKind.make("fixture_vault");
const builtIn = SecretProviderKind.make("one_password");
const selection = (pluginId = "example/vault", enabled = true): SecretProviderPluginSelection => ({
  format: 1,
  plugins: [
    {
      enabled,
      release: {
        format: 1,
        pluginId,
        releaseId: "one",
        ...secretProviderHostCompatibility,
        providers: [
          {
            localId: "vault",
            kind,
            label: "Fixture vault",
            referencePlaceholder: "fixture://item",
            invalidReferenceMessage: "Use a fixture reference.",
            configFields: [{ key: "account", label: "Account", required: true, maxLength: 64 }],
          },
        ],
        artifacts: {
          node: { entry: "https://example.test/mf-manifest.json", expose: "./secret-provider" },
        },
      },
    },
  ],
});

describe("secret provider ownership", () => {
  it("keeps omitted and disabled ownership, permits restoration, and rejects adoption", () => {
    const selected = selection();
    const original = planSecretProviderOwnership(selected, [], [builtIn]);
    expect(planSecretProviderOwnership({ format: 1, plugins: [] }, original, [builtIn])).toEqual(
      original,
    );
    expect(
      planSecretProviderOwnership(selection("example/vault", false), original, [builtIn]),
    ).toEqual(original);
    expect(planSecretProviderOwnership(selected, original, [builtIn])).toEqual(original);
    expect(() =>
      planSecretProviderOwnership(selection("other/vault"), original, [builtIn]),
    ).toThrow("already owned");
    const changedKind = structuredClone(selected);
    const release = changedKind.plugins[0]!.release;
    expect(() =>
      planSecretProviderOwnership(
        {
          ...changedKind,
          plugins: [
            {
              enabled: true,
              release: {
                ...release,
                providers: [
                  { ...release.providers[0]!, kind: SecretProviderKind.make("other_vault") },
                ],
              },
            },
          ],
        },
        original,
        [builtIn],
      ),
    ).toThrow("change its owned kind");
  });

  it("never replaces a built-in provider with a remote artifact", () => {
    const chosen = selection("t3/builtin");
    const release = chosen.plugins[0]!.release;
    expect(() =>
      planSecretProviderOwnership(
        {
          ...chosen,
          plugins: [
            {
              enabled: false,
              release: {
                ...release,
                providers: [{ ...release.providers[0]!, localId: builtIn, kind: builtIn }],
              },
            },
          ],
        },
        [],
        [builtIn],
      ),
    ).toThrow("cannot be selected");
  });

  it("rejects ambiguous plugin catalogs and duplicate public fields", () => {
    const selected = selection();
    expect(() =>
      decodeSecretProviderPluginSelection({
        ...selected,
        plugins: [...selected.plugins, ...selected.plugins],
      }),
    ).toThrow("selected twice");
    const release = selected.plugins[0]!.release;
    const provider = release.providers[0]!;
    expect(() =>
      decodeSecretProviderPluginSelection({
        ...selected,
        plugins: [
          {
            enabled: true,
            release: {
              ...release,
              providers: [{ ...provider, capabilities: ["unlock", "unlock"] }],
            },
          },
        ],
      }),
    ).toThrow("capability twice");
    expect(() =>
      decodeSecretProviderPluginSelection({
        ...selected,
        plugins: [
          {
            enabled: true,
            release: {
              ...release,
              providers: [
                { ...provider, configFields: [...provider.configFields, ...provider.configFields] },
              ],
            },
          },
        ],
      }),
    ).toThrow("public configuration field");
    expect(() =>
      planSecretProviderOwnership(
        {
          ...selected,
          plugins: [
            {
              enabled: true,
              release: {
                ...release,
                providers: [provider, provider],
              },
            },
          ],
        },
        [],
        [builtIn],
      ),
    ).toThrow("twice");
  });
});
