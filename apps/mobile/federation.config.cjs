const nativeShareKeys = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-native",
  "effect/Effect",
  "effect/Schema",
  "effect/Context",
  "effect/Layer",
  "effect/Scope",
  "effect/Stream",
  "@t3tools/plugin-api/native",
  "@t3tools/plugin-api/feature-services",
  "@t3tools/plugin-api/feature-state",
  "@t3tools/plugin-api/feature-project-storage",
];

function nativeShares(versions, producer = false) {
  return Object.fromEntries(
    nativeShareKeys.map((key) => [
      key,
      {
        singleton: true,
        ...(producer ? { import: false } : { eager: true }),
        version:
          key === "react-native"
            ? versions.reactNative
            : key.startsWith("react")
              ? versions.react
              : key.startsWith("effect/")
                ? versions.effect
                : "1.0.0",
        requiredVersion:
          key === "react-native"
            ? versions.reactNative
            : key.startsWith("react")
              ? versions.react
              : key.startsWith("effect/")
                ? versions.effect
                : "1.0.0",
      },
    ]),
  );
}

module.exports = { nativeShareKeys, nativeShares };
