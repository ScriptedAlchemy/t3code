function nativeFederationShares(resolvePackage, remote = false) {
  const effectVersion = resolvePackage("effect/package.json").version;
  const versions = {
    react: resolvePackage("react/package.json").version,
    "react-native": resolvePackage("react-native/package.json").version,
    "effect/Effect": effectVersion,
    "effect/Schema": effectVersion,
    "@t3tools/plugin-api/feature-services": "0.0.0",
  };
  return Object.fromEntries(
    Object.entries(versions).map(([key, version]) => [
      key,
      {
        version,
        requiredVersion: version,
        singleton: true,
        strictVersion: true,
        eager: true,
        ...(remote ? { import: false } : {}),
      },
    ]),
  );
}

module.exports = { nativeFederationShares };
