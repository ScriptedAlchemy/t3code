import { defineFeatureService } from "@t3tools/plugin-api/feature-services";
import * as Schema from "effect/Schema";

export const notesService = defineFeatureService({
  id: "example/native-scoped-note",
  version: "1",
  target: "native",
  scope: "thread",
  input: Schema.String,
  output: Schema.String,
  error: Schema.String,
});
