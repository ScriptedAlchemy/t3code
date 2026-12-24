import { define } from "rstack";
import { sharedConfig } from "../../rstack.shared.ts";

define.extends([sharedConfig]);
define.test({
  // Externalized, @cursor/sdk never sends the "ancestor Cursor rules" request context to the
  // fake backend and the test times out. Bundling it fixes that.
  output: { bundleDependencies: ["@cursor/sdk"] },
});
