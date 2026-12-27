import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SkillsLibrary from "./SkillsLibrary.ts";

it.effect("does not read settings or inspect accounts when the plugin is absent", () =>
  Effect.gen(function* () {
    const library = yield* SkillsLibrary.SkillsLibrary;
    expect(yield* Effect.flip(library.refresh)).toMatchObject({ _tag: "SkillsLibraryError" });
    expect(yield* Effect.flip(library.status)).toMatchObject({ _tag: "SkillsLibraryError" });
  }).pipe(
    Effect.provide(
      SkillsLibrary.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            FeatureRuntime.layerEmpty,
            ServerConfig.layerTest("/fixture", { prefix: "skills-library-" }),
            Layer.mock(ProviderInstanceRegistry)({}),
            Layer.mock(ServerSettingsService)({}),
          ),
        ),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);
