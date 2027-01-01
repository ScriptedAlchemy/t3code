import { describe, expect, it } from "@rstest/core";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { NO_ENVIRONMENT_ID } from "./scoped.ts";

const isEnvironmentId = Schema.is(EnvironmentId);

describe("the stand-in for no environment", () => {
  it("is a valid environment id, where an empty one throws during render", () => {
    // Hooks subscribe with it before an environment is chosen; an empty id crashed the app's root.
    expect(isEnvironmentId(NO_ENVIRONMENT_ID)).toBe(true);
    expect(() => EnvironmentId.make("")).toThrow();
  });
});
