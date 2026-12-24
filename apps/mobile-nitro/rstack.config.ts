import { define } from "rstack";

import { sharedConfig } from "../../rstack.shared.ts";

define.extends([sharedConfig]);
define.test({
  include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  // Eager Node externals load native modules before their mocks and break Intl side-effect order.
  output: { bundleDependencies: true },
});
