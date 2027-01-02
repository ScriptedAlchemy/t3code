import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { FeatureDomainReadError } from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import type { FeatureProviders } from "../textGeneration/FeatureProviders.ts";

const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });

/** The invocation owns the live project, thread, and permission checks. */
export const readGenerationModels = Effect.fn("FeatureInvocation.generationModels")(function* (
  projectId: ProjectId,
  providers: Pick<FeatureProviders["Service"], "models">,
  isCurrent: Effect.Effect<boolean>,
) {
  if (!(yield* isCurrent)) return yield* unavailable();
  let currentOffers = () => models;
  const models = yield* providers
    .models(projectId, (current) => {
      currentOffers = current;
    })
    .pipe(Effect.mapError(unavailable));
  if (!(yield* isCurrent)) return yield* unavailable();
  const current = currentOffers();
  if (models.length && !current.length) return yield* unavailable();
  return current.map(({ instanceId, model, revision }) => ({ instanceId, model, revision }));
});
