import { describe, expect, it } from "effect-rstest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { readGenerationModels } from "./FeatureGenerationModels.ts";

const projectId = ProjectId.make("project:generation");
const otherProjectId = ProjectId.make("project:other");
const selection = {
  instanceId: ProviderInstanceId.make("fixture-provider"),
  model: "fixture-model",
  revision: "opaque-revision",
};

describe("readGenerationModels", () => {
  it.effect("lists only the scoped project's choices and projects public selection fields", () =>
    Effect.gen(function* () {
      const list = {
        models: (id: ProjectId) =>
          Effect.succeed(
            id === projectId
              ? [{ ...selection, account: "private-account", endpoint: "private-endpoint" }]
              : [],
          ),
      };
      expect(yield* readGenerationModels(projectId, list, Effect.succeed(true))).toEqual([
        selection,
      ]);
      expect(yield* readGenerationModels(otherProjectId, list, Effect.succeed(true))).toEqual([]);
    }),
  );

  it.effect("withholds pending choices on revocation and refuses a retained read", () =>
    Effect.gen(function* () {
      let current = true;
      let calls = 0;
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const read = readGenerationModels(
        projectId,
        {
          models: () =>
            Effect.gen(function* () {
              calls += 1;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(resume);
              return [selection];
            }),
        },
        Effect.sync(() => current),
      );
      const pending = yield* Effect.forkChild(read);
      yield* Deferred.await(started);
      current = false;
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(pending).pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(yield* read.pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(calls).toBe(1);
    }),
  );

  it.effect("withholds choices replaced while checking final project access", () =>
    Effect.gen(function* () {
      let current = true;
      let reads = 0;
      const read = readGenerationModels(
        projectId,
        {
          models: (_, retainCheck) => {
            retainCheck?.(() => (current ? [selection] : []));
            return Effect.succeed([selection]);
          },
        },
        Effect.sync(() => {
          if (++reads === 2) current = false;
          return true;
        }),
      );
      expect(yield* read.pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
    }),
  );

  it.effect("maps ineligible provider lookup failures to an unavailable read", () =>
    Effect.gen(function* () {
      const read = readGenerationModels(
        projectId,
        {
          models: () =>
            Effect.fail(new FeatureGenerationError({ code: "stale", retryable: false })),
        },
        Effect.succeed(true),
      );
      expect(yield* read.pipe(Effect.flip)).toMatchObject({
        _tag: "FeatureDomainReadError",
        reason: "unavailable",
      });
    }),
  );
});
