import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "effect-rstest";
import { mSource } from "gt-i18n";

import type { ProvidersEnvironment } from "../providersMatrix.ts";
import { scopedChoice } from "../scopedChoice.ts";
import { scopedSwitch } from "../scopedSwitch.ts";
import { pluginGenerationTargets, pluginPauseTargets } from "./index.ts";

const PLUGIN = "example/summaries";

function environment(
  label: string,
  options: {
    readonly settings?: Partial<ServerSettings>;
    readonly readOnly?: boolean;
    readonly unsupported?: boolean;
    readonly uninstalled?: boolean;
    readonly locked?: ReadonlyArray<string>;
  } = {},
) {
  return {
    environmentId: EnvironmentId.make(label),
    label,
    online: true,
    canWriteSettings: options.readOnly !== true,
    config: {
      settings: { ...DEFAULT_SERVER_SETTINGS, ...options.settings },
      featurePlugins: options.uninstalled ? [] : [{ pluginId: PLUGIN, usesModels: true }],
      environment: { capabilities: { pluginGenerationControls: options.unsupported !== true } },
      ...(options.locked && {
        managedPolicy: { organization: "Acme", lockedSettings: options.locked },
      }),
    },
  } as unknown as ProvidersEnvironment;
}

const labels = (environments: ReadonlyArray<ProvidersEnvironment>) =>
  environments.map(({ label }) => label);

describe("plugin model use across environments", () => {
  it("writes consent, limits and the pause only where this client may and the server enforces them", () => {
    const environments = [
      environment("Fresh"),
      environment("Allowed", {
        settings: { pluginGeneration: { [PLUGIN]: { enabled: true, dailyCallLimit: 7 } } },
      }),
      environment("Read only", { readOnly: true }),
      environment("Managed", { locked: ["pluginGeneration", "pausePluginGeneration"] }),
      environment("Old", { unsupported: true }),
      environment("Without it", { uninstalled: true }),
    ];
    const targets = pluginGenerationTargets(environments, PLUGIN);
    const consent = scopedSwitch(targets.enabled, mSource);
    expect(consent).toMatchObject({ value: false, mixed: true, disabled: false });
    expect(labels(consent.writes(true))).toEqual(["Fresh"]);
    expect(labels(consent.writes(false))).toEqual(["Allowed"]);

    const limit = scopedChoice(targets.dailyCallLimit, mSource);
    expect(limit.value).toBeNull();
    expect(labels(limit.writes(100))).toEqual(["Fresh", "Allowed"]);

    // The pause covers every plugin, so it doesn't depend on this one being installed.
    const pause = scopedSwitch(pluginPauseTargets(environments), mSource);
    expect(labels(pause.writes(true))).toEqual(["Fresh", "Allowed", "Without it"]);
  });
});
