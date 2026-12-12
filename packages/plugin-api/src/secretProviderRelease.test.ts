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
    expect(original).toEqual([
      { pluginId: "t3/builtin", localId: "one_password", kind: builtIn },
      { pluginId: "example/vault", localId: "vault", kind },
    ]);
    expect(planSecretProviderOwnership({ format: 1, plugins: [] }, original, [builtIn])).toEqual(
      original,
    );
    expect(
      planSecretProviderOwnership(selection("example/vault", false), original, [builtIn]),
    ).toEqual(original);
    expect(planSecretProviderOwnership(selected, original, [builtIn])).toEqual(original);
    expect(() =>
      planSecretProviderOwnership(selection("other/vault"), original, [builtIn]),
    ).toThrow(Error);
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
    ).toThrow(Error);
  });

  it("reserves built-in slots for matching releases from the built-in owner", () => {
    const chosen = selection("t3/builtin");
    const release = chosen.plugins[0]!.release;
    const provider = { ...release.providers[0]!, localId: builtIn, kind: builtIn };
    const replacement = { ...release, providers: [provider] as const };
    const retained = planSecretProviderOwnership({ format: 1, plugins: [] }, [], [builtIn]);

    for (const enabled of [true, false]) {
      expect(
        planSecretProviderOwnership(
          { format: 1, plugins: [{ enabled, release: replacement }] },
          retained,
          [builtIn],
        ),
      ).toEqual(retained);
    }
    for (const invalid of [
      { ...replacement, pluginId: "example/vault" },
      { ...replacement, providers: [{ ...provider, localId: "alias" }] as const },
      { ...replacement, providers: [{ ...provider, localId: kind, kind }] as const },
    ]) {
      expect(() =>
        planSecretProviderOwnership(
          { format: 1, plugins: [{ enabled: true, release: invalid }] },
          retained,
          [builtIn],
        ),
      ).toThrow(Error);
    }
  });

  it("rejects ambiguous plugin catalogs and duplicate public fields", () => {
    const selected = selection();
    expect(() =>
      decodeSecretProviderPluginSelection({
        ...selected,
        plugins: [...selected.plugins, ...selected.plugins],
      }),
    ).toThrow(Error);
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
    ).toThrow(Error);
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
    ).toThrow(Error);
  });
});
