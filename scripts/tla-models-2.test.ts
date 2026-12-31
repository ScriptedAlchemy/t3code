import { describe, it } from "effect-rstest";

import { listModels } from "../.github/scripts/ci-changes.cjs";
import { modelChecks } from "./tlaModels.ts";

// Part 2 of 4 of every model check (see tlaModels.ts); the parts run side by side.
describe("models hold, and fail once a production rule breaks", () => {
  it.each(modelChecks(listModels(), 2, 4))("$name", ({ run }) => run());
});
