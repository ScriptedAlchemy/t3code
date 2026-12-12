import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderPreparationDeclaration } from "@t3tools/plugin-api/provider-preparation";

export const preparationIdentity = {
  pluginId: "t3/fixture-preparation",
  releaseId: "fixture-preparation-v1",
  hostApiVersion: "1",
} as const;

export const preparationDeclaration = {
  localId: "prepare-fixture",
  version: "1",
  driverKinds: [ProviderDriverKind.make("federationFixture")],
  order: 10,
  configFields: ["model"],
  environmentNames: ["T3_FIXTURE_PREPARATION"],
} satisfies ProviderPreparationDeclaration;
