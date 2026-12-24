import { define } from "rstack";
import { sharedConfig } from "../../rstack.shared.ts";

define.extends([sharedConfig]);
define.test({
  include: ["src/**/*.test.ts", "stories/**/*.story.ts", "benchmarks/**/*.test.ts"],
});
