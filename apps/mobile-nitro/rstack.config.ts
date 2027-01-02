import { define } from "rstack";
import { defineInlineProject } from "rstack/test";

import { sharedConfig, sharedTest } from "../../rstack.shared.ts";

define.extends([sharedConfig]);
define.test({
  projects: [
    defineInlineProject({
      ...sharedTest,
      name: "mobile-nitro",
      include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
      // Eager Node externals load native modules before their mocks and break Intl side-effect order.
      output: { bundleDependencies: true },
    }),
    defineInlineProject({
      ...sharedTest,
      name: "mobile-nitro-react",
      include: ["src/**/*.test.tsx"],
      // These tests mock Nitro's native views and render through react-dom.
      testEnvironment: { name: "jsdom", prebundle: false },
      tools: {
        swc: {
          jsc: {
            transform: { verbatimModuleSyntax: true, react: { runtime: "automatic" } },
          },
        },
      },
    }),
  ],
});
