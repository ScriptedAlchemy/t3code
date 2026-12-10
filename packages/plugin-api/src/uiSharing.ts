// Keep React declarations off the provider sharing entry point: its Node consumers have no DOM lib.
import reactPackageJson from "react/package.json" with { type: "json" };

import { UI_PLUGIN_API_VERSION } from "./uiRelease.ts";

export const uiHostCompatibility = {
  hostApiVersion: UI_PLUGIN_API_VERSION,
  reactVersion: reactPackageJson.version,
} as const;

export const uiClientShareKeys = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@t3tools/plugin-api/ui",
] as const;

// Host application contexts a UI plugin may opt into. These stay out of `uiClientShareKeys` so a
// producer that never imports them needs no dependency and no share entry: `import.meta.resolve`
// throws for a package the producer has not installed.
export const uiHostContextShareKeys = ["@tanstack/react-router", "gt-react"] as const;

export const uiShareConfig = (key: string) => ({
  singleton: true,
  strictVersion: true,
  requiredVersion:
    key === "react" || key.startsWith("react/")
      ? uiHostCompatibility.reactVersion
      : (false as const),
});

export interface UiHostContextVersions {
  readonly reactRouter: string;
  readonly gtReact: string;
}

const contextShareConfig = (requiredVersion: string) => ({
  singleton: true,
  strictVersion: true,
  requiredVersion,
});

export const makeUiHostShares = (modules: Readonly<Record<string, object>>) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = uiShareConfig(key);
      return [
        key,
        {
          version: shareConfig.requiredVersion || "0.0.0",
          lib: () => module,
          shareConfig,
        },
      ] as const;
    }),
  );

export const makeUiHostContextShares = (
  modules: Record<(typeof uiHostContextShareKeys)[number], object>,
  versions: UiHostContextVersions,
) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = contextShareConfig(
        key === "@tanstack/react-router" ? versions.reactRouter : versions.gtReact,
      );
      return [
        key,
        {
          version: shareConfig.requiredVersion,
          lib: () => module,
          shareConfig,
        },
      ] as const;
    }),
  );

export const uiHostContextProducerShares = (
  versions: Partial<UiHostContextVersions>,
  resolve: (key: string) => string = (key) => key,
) =>
  Object.fromEntries(
    uiHostContextShareKeys.flatMap((key) => {
      const version = key === "@tanstack/react-router" ? versions.reactRouter : versions.gtReact;
      if (version === undefined) return [];
      const config = {
        ...contextShareConfig(version),
        shareKey: key,
        import: false as const,
      };
      return [
        [key, config],
        [resolve(key), config],
      ];
    }),
  );
