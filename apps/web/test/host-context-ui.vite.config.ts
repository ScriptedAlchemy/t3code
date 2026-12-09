import * as NodeURL from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import "vite-plus/test/config";

import webConfig from "../vite.config.ts";

// Opt-in: this check consumes an independently built and staged UI artifact.
export default defineConfig(async (environment) => {
  const host = await (typeof webConfig === "function" ? webConfig(environment) : webConfig);
  return {
    ...host,
    root: NodeURL.fileURLToPath(new URL("..", import.meta.url)),
    optimizeDeps: {
      ...host.optimizeDeps,
      // The remote discovers host shares after collection; prebundle their transitive imports before the first navigation.
      entries: ["test/host-context-ui.browser.test.tsx", "test/pr-lens-ui.browser.test.tsx"],
      include: [
        ...(host.optimizeDeps?.include ?? []),
        "vite-plus/test/browser",
        "@module-federation/runtime",
        "@base-ui/react/alert-dialog",
        "@base-ui/react/autocomplete",
        "@base-ui/react/checkbox",
        "@base-ui/react/collapsible",
        "@base-ui/react/combobox",
        "@base-ui/react/menu",
        "@base-ui/react/number-field",
        "@base-ui/react/popover",
        "@base-ui/react/radio-group",
        "@base-ui/react/radio",
        "@base-ui/react/switch",
        "@base-ui/react/toggle-group",
        "@base-ui/react/toggle",
        "@daypicker/react",
        "@dnd-kit/core",
        "@dnd-kit/modifiers",
        "@dnd-kit/utilities",
        "@legendapp/list/react",
        "@pierre/diffs/utils/getFiletypeFromFileName",
        "@pierre/diffs/utils/parsePatchFiles",
        "@pierre/trees",
        "effect/Cache",
        "effect/FiberSet",
        "effect/Hash",
        "effect/PartitionedSemaphore",
        "effect/PubSub",
        "effect/RcMap",
        "effect/Request",
        "effect/RequestResolver",
        "effect/SchemaParser",
        "effect/http/FetchHttpClient",
        "effect/http/Headers",
        "effect/http/UrlParams",
        "effect/jose/JoseError",
        "effect/jose/Jwk",
        "effect/jose/Jws",
        "effect/jose/Jwt",
        "effect/rpc/RpcClientError",
        "@t3tools/shared > @noble/curves/nist",
        "@t3tools/shared > hast-util-sanitize",
        "@t3tools/shared > remark-math",
      ],
      exclude: [...(host.optimizeDeps?.exclude ?? []), "get-east-asian-width"],
    },
    test: {
      name: "host-context-federation",
      include: ["test/host-context-ui.browser.test.tsx", "test/pr-lens-ui.browser.test.tsx"],
      setupFiles: ["./test/browserSetup.ts"],
      hookTimeout: 15_000,
      testTimeout: 15_000,
      browser: {
        enabled: true,
        headless: true,
        provider: playwright(),
        instances: [{ browser: "chromium" }],
        screenshotFailures: false,
        commands: {
          resetPointer: async ({ page }) => {
            await page.mouse.move(-1, -1);
          },
        },
      },
    },
  };
});
