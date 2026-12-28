import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ListTextGeneratorModelsInput,
  ListTextGeneratorModelsResult,
} from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { it as effectIt } from "effect-rstest";
import { describe, expect, it } from "@rstest/core";

import {
  createTextGeneratorModelAtoms,
  nextTextGeneratorId,
  textGeneratorModelsKey,
} from "./textGenerators.ts";

describe("nextTextGeneratorId", () => {
  it("skips ids that would make a selection name another target", () => {
    const settings = {
      providerInstances: {
        [ProviderInstanceId.make("openai")]: { driver: ProviderDriverKind.make("codex") },
      },
      textGenerators: {
        [ProviderInstanceId.make("openai-2")]: {
          kind: "openaiCompatible" as const,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "",
          enabled: true,
        },
      },
    };
    const providers = [{ instanceId: ProviderInstanceId.make("openai-3") }];

    expect(nextTextGeneratorId("openai", settings, providers)).toBe("openai-4");
    // A driver's default instance id is taken even before it has a snapshot or config.
    expect(nextTextGeneratorId("cursor", settings, [])).toBe("cursor-2");
    expect(nextTextGeneratorId("openrouter", settings, providers)).toBe("openrouter");
  });
});

describe("createTextGeneratorModelAtoms", () => {
  const environmentId = EnvironmentId.make("env");

  function setup(
    ids: readonly string[],
    listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, string>,
  ) {
    const registry = AtomRegistry.make();
    const atoms = createTextGeneratorModelAtoms({
      label: "list models",
      run: (_registry, { input }) => listModels(input),
    });
    const catalog = atoms.catalogAtom(
      JSON.stringify(
        ids.map((id) =>
          textGeneratorModelsKey(environmentId, ProviderInstanceId.make(id), {
            kind: "openaiCompatible",
            baseUrl: "https://api.example.test/v1",
            apiKey: "",
            enabled: true,
          }),
        ),
      ),
    );
    registry.mount(catalog);
    return {
      registry,
      atoms,
      catalog,
      read: (index: number) =>
        AtomRegistry.getResult(
          registry,
          Atom.map(catalog, (results) => results[index]!),
          { suspendOnWaiting: true },
        ),
      [Symbol.dispose]: () => registry.dispose(),
    };
  }

  effectIt.effect("shows a failed list and loads it on a reread with unchanged settings", () =>
    Effect.gen(function* () {
      let reply: Effect.Effect<ListTextGeneratorModelsResult, string> = Effect.fail("offline");
      using h = setup(["api"], () => reply);
      expect(yield* Effect.flip(h.read(0))).toBe("offline");
      expect(h.registry.get(h.catalog)[0]?._tag).toBe("Failure");

      const models = [{ id: "recovered-model", name: "Recovered model" }];
      reply = Effect.succeed({ models });
      h.atoms.reread(h.registry, environmentId, ProviderInstanceId.make("api"));
      expect(yield* h.read(0)).toEqual(models);
    }),
  );

  effectIt.effect("shows each API's models while another list is still loading", () =>
    Effect.gen(function* () {
      const slow = yield* Deferred.make<ListTextGeneratorModelsResult>();
      const ready = [{ id: "ready-model", name: "Ready model" }];
      using h = setup(["slow-api", "ready-api"], ({ id }) =>
        id === "slow-api" ? Deferred.await(slow) : Effect.succeed({ models: ready }),
      );
      expect(yield* h.read(1)).toEqual(ready);
      expect(h.registry.get(h.catalog)[0]?.waiting).toBe(true);

      const late = [{ id: "slow-model", name: "Slow model" }];
      yield* Deferred.succeed(slow, { models: late });
      expect(yield* h.read(0)).toEqual(late);
      expect(h.registry.get(h.catalog)[1]?._tag).toBe("Success");
    }),
  );
});
