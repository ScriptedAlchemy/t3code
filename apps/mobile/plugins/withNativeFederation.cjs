const { withAppBuildGradle, withXcodeProject } = require("expo/config-plugins");

const MARKER = "t3code-native-federation";

function androidBundle(contents) {
  if (contents.includes(MARKER)) return contents;
  if (!/^\s*cliFile\s*=.*$/m.test(contents) || !/^\s*bundleCommand\s*=.*$/m.test(contents))
    throw new Error(
      "Cannot configure native federation: Expo's Android bundle settings are missing.",
    );
  return contents
    .replace(
      /^\s*cliFile\s*=.*$/m,
      `    // ${MARKER}\n    cliFile = new File(projectRoot, "scripts/federation-cli.cjs")`,
    )
    .replace(/^\s*bundleCommand\s*=.*$/m, '    bundleCommand = "bundle-mf-host"');
}

function iosBundle(contents) {
  if (contents.includes(MARKER)) return contents;
  const lines = contents.split("\n");
  const index = lines.findIndex((line) => line.includes("/scripts/react-native-xcode.sh"));
  if (index === -1)
    throw new Error(
      "Cannot configure native federation: the React Native Xcode bundle phase is missing.",
    );
  lines.splice(
    index,
    0,
    `# ${MARKER}`,
    'export CLI_PATH="$PROJECT_ROOT/scripts/federation-cli.cjs"',
    'export BUNDLE_COMMAND="bundle-mf-host"',
  );
  return lines.join("\n");
}

module.exports = function withNativeFederation(config) {
  const android = withAppBuildGradle(config, (next) => {
    if (next.modResults.language !== "groovy")
      throw new Error("Native federation requires Expo's Groovy build template.");
    next.modResults.contents = androidBundle(next.modResults.contents);
    return next;
  });
  return withXcodeProject(android, (next) => {
    const phases = next.modResults.hash.project.objects.PBXShellScriptBuildPhase ?? {};
    const phase = Object.values(phases).find(
      (item) =>
        typeof item === "object" && item.name?.includes("Bundle React Native code and images"),
    );
    if (!phase) throw new Error("Cannot find the React Native Xcode bundle phase.");
    phase.shellScript = JSON.stringify(iosBundle(JSON.parse(phase.shellScript)));
    return next;
  });
};

module.exports.androidBundle = androidBundle;
module.exports.iosBundle = iosBundle;
