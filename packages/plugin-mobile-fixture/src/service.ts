import {
  defineFeatureService,
  implementFeatureService,
} from "@t3tools/plugin-api/feature-services";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const featureService = implementFeatureService({
  localId: "greeting",
  definition: defineFeatureService({
    id: "t3/native-fixture-greeting",
    version: "1",
    scope: "environment",
    target: "native",
    input: Schema.String,
    output: Schema.String,
    error: Schema.Never,
  }),
  acquire: Effect.succeed((name: string) => Effect.succeed(`Hello, ${name}!`)),
});
