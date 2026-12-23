import { define } from "rstack";
import { sharedConfig } from "../../rstack.shared.ts";

define.extends([sharedConfig]);
define.test({
  // @alchemy.run/test/Vitest imports vitest and @effect/vitest directly. Bundling it lets
  // the aliases route its hooks and `it.live` to Rstest; a package-name pattern did not.
  resolve: { alias: { vitest: "@rstest/core", "@effect/vitest": "effect-rstest" } },
  output: { bundleDependencies: true },
});
