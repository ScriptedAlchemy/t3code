import { defineConfig } from "oxfmt";

export default defineConfig({
  ignorePatterns: [
    ".repos/**",
    "infra/task-cache/vendor/**",
    // Macroscope requires one glob per line; Markdown formatting corrupts it.
    ".macroscope/ignore.md",
    ".alchemy",
    "dist",
    "dist-electron",
    "node_modules",
    "pnpm-lock.yaml",
    "*.tsbuildinfo",
    "**/routeTree.gen.ts",
    "**/*.graphql.ts",
    "packages/source-control-github/schema/**",
    "apps/server/schema/**",
    "apps/mobile/android/**",
    "apps/mobile/ios/**",
    "apps/mobile/uniwind-types.d.ts",
    // Vendored and generated C.
    "apps/mobile/modules/t3-highlights/Vendor/**",
    "apps/mobile/modules/t3-highlights/cpp/generated/**",
    "apps/mobile/modules/t3-highlights/nitrogen/generated/**",
    "apps/mobile-nitro/Modules/T3Highlights/lexer/Vendor/**",
    "apps/mobile-nitro/Modules/T3Highlights/lexer/generated/**",
    "*.icon/**",
  ],
  sortPackageJson: {},
  overrides: [
    {
      files: [".devcontainer/devcontainer.json"],
      options: {
        trailingComma: "none",
      },
    },
    {
      // Short messages on one line. Collapsing also undoes the indentation `gt generate` writes.
      files: ["apps/*/src/i18n/translations/*.json"],
      options: {
        printWidth: 320,
        objectWrap: "collapse",
      },
    },
  ],
});
