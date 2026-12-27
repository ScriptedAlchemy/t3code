import { describe, expect, it } from "effect-rstest";

import { nativeReplacements } from "./PstackFeatureHost.ts";
import { claudeNativePluginOverrides, codexNativePluginOverrideArgs } from "./nativePlugins.ts";

const prefixes = new Set(["pstack"]);

describe("native skill pack plugins", () => {
  it("only the active owner can replace its prefix on a declared harness", () => {
    const pack = {
      pluginId: "example/review",
      releaseId: "review-1",
      hostApiVersion: "1",
      generation: "loaded",
      available: true,
      skillPack: { prefix: "review", operationId: "pack", replacesNative: ["codex"] },
      operations: [{ localId: "pack", scope: "project", access: "read", version: "1" }],
    } as const;
    const other = {
      ...pack,
      pluginId: "other/review",
      skillPack: { prefix: "review", operationId: "pack" },
    };
    expect(nativeReplacements([other, pack], "codex")).toEqual(new Set());
    expect(nativeReplacements([pack], "claude")).toEqual(new Set());
    expect(nativeReplacements([{ ...pack, operations: [] }], "codex")).toEqual(new Set());
    const selected = nativeReplacements([{ ...other, available: false }, pack], "codex");
    expect(
      codexNativePluginOverrideArgs(selected, '[plugins."review@local"]\n[plugins."pstack@local"]'),
    ).toEqual(["-c", "plugins.review@local.enabled=false"]);
    const undeclared = {
      ...pack,
      pluginId: "t3/pstack",
      releaseId: "pstack-0.16.0-t3code.1",
      skillPack: { prefix: "pstack", operationId: "pack" },
    };
    expect(nativeReplacements([undeclared], "claude")).toEqual(new Set());
    const declared = {
      ...undeclared,
      skillPack: { ...undeclared.skillPack, replacesNative: ["claude"] as const },
    };
    expect(nativeReplacements([declared], "claude")).toEqual(prefixes);
    expect(nativeReplacements([{ ...declared, available: false }], "claude")).toEqual(new Set());
  });

  it("disables every addressable Codex pstack plugin and nothing else", () => {
    const config = [
      '[plugins."pstack@pstack-codex"]',
      "enabled = true",
      '  [plugins."pstack@other"]',
      "enabled = false",
      '[plugins."pstack-extra@local"]',
      '[plugins."tracedecay@local"]',
      '[plugins."pstack@dotted.market"]',
      "[marketplaces.pstack-codex]",
    ].join("\n");
    expect(codexNativePluginOverrideArgs(prefixes, config)).toEqual([
      "-c",
      "plugins.pstack@pstack-codex.enabled=false",
      "-c",
      "plugins.pstack@other.enabled=false",
    ]);
    expect(codexNativePluginOverrideArgs(prefixes, '[plugins."tracedecay@local"]\n')).toEqual([]);
    for (const config of [
      "[plugins.'pstack@local']\nenabled = true\n",
      'plugins."pstack@local".enabled = true\n',
      '[plugins]\n"pstack@local" = { enabled = true }\n',
      'plugins = { "pstack@local" = { enabled = true } }\n',
    ]) {
      expect(codexNativePluginOverrideArgs(prefixes, config)).toEqual([
        "-c",
        "plugins.pstack@local.enabled=false",
      ]);
    }
    expect(
      codexNativePluginOverrideArgs(prefixes, 'instructions = """\n[plugins."pstack@fake"]\n"""\n'),
    ).toEqual([]);
    expect(codexNativePluginOverrideArgs(prefixes, '[plugins."pstack@broken"')).toEqual([]);
  });

  it("disables only Claude pstack plugins that settings enable", () => {
    expect(
      claudeNativePluginOverrides(
        prefixes,
        new Map([
          ["pstack@cursor-plugins", true],
          ["pstack@off", false],
          ["tracedecay@local", true],
        ]),
      ),
    ).toEqual({ "pstack@cursor-plugins": false });
    expect(
      claudeNativePluginOverrides(prefixes, new Map([["tracedecay@local", true]])),
    ).toBeUndefined();
  });
});
