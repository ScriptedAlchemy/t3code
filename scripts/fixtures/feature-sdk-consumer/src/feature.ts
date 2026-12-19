import * as Effect from "effect/Effect";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";

export const feature = { ready: Effect.succeed("ready"), defineFeatureOperation };
