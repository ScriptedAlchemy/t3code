import { define } from "rstack";
import { sharedConfig } from "../rstack.shared.ts";

define.extends([sharedConfig]);
define.test({
  // SWC drops `export { X }` when a file also declares `type X`, so apps/server's imports of
  // plugin-api's merged value/type exports (FeatureTaskDeclaration) come back undefined.
  tools: { swc: { jsc: { transform: { verbatimModuleSyntax: true } } } },
});
