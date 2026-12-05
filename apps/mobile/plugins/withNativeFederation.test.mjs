import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { compileModsAsync, IOSConfig, withPlugins } = require("expo/config-plugins");
const plugin = require.resolve("./withNativeFederation.cjs");
const archive = NodePath.join(
  NodePath.dirname(require.resolve("expo/package.json")),
  "template.tgz",
);
const templateFile = (path) =>
  NodeChildProcess.execFileSync("tar", ["-xOf", archive, `package/${path}`], { encoding: "utf8" });
const androidTemplate = templateFile("android/app/build.gradle");
const iosTemplate = templateFile("ios/HelloWorld.xcodeproj/project.pbxproj");
const projectRoots = [];

afterEach(() => {
  for (const root of projectRoots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function nativeProject({ android = androidTemplate, ios = iosTemplate, kotlin = false } = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "native-federation-plugin-"));
  projectRoots.push(root);
  const androidPath = NodePath.join(root, `android/app/build.gradle${kotlin ? ".kts" : ""}`);
  const iosPath = NodePath.join(root, "ios/HelloWorld.xcodeproj/project.pbxproj");
  for (const [path, contents] of [
    [androidPath, android],
    [iosPath, ios],
  ]) {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, contents);
  }
  return {
    root,
    androidPath,
    iosPath,
    readAndroid: () => NodeFS.readFileSync(androidPath, "utf8"),
    readIos: () => NodeFS.readFileSync(iosPath, "utf8"),
    parseIos: () => IOSConfig.XcodeUtils.getPbxproj(root),
    async compile(platforms = ["android", "ios"]) {
      // Run the installed Expo providers and only this registered plugin. Other app plugins
      // need full native projects or external build tools unrelated to these bundle settings.
      const config = withPlugins(
        { name: "HelloWorld", slug: "hello-world", _internal: { projectRoot: root } },
        [plugin],
      );
      await compileModsAsync(config, { projectRoot: root, platforms });
    },
  };
}

function bundlePhase(project) {
  const phases = Object.entries(project.hash.project.objects.PBXShellScriptBuildPhase).filter(
    ([, phase]) =>
      typeof phase === "object" && phase.name?.includes("Bundle React Native code and images"),
  );
  expect(phases, "one native app bundle phase").toHaveLength(1);
  return phases[0];
}

function withoutAndroidBundleSettings(contents) {
  return contents
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(cliFile|bundleCommand)\s*=/.test(line) && !line.includes("t3code-native-federation"),
    );
}

describe("withNativeFederation installed Expo templates", () => {
  it("registers the Android host bundler while preserving assets, codegen and Hermes build settings", async () => {
    const project = nativeProject();
    await project.compile(["android"]);
    const result = project.readAndroid();
    expect(result.match(/^\s*cliFile\s*=.*$/gm)).toEqual([
      '    cliFile = new File(projectRoot, "scripts/federation-cli.cjs")',
    ]);
    expect(result.match(/^\s*bundleCommand\s*=.*$/gm)).toEqual([
      '    bundleCommand = "bundle-mf-host"',
    ]);
    expect(withoutAndroidBundleSettings(result)).toEqual(
      withoutAndroidBundleSettings(androidTemplate),
    );
    expect(result).toContain('implementation("com.facebook.react:hermes-android")');
    expect(result).toContain("autolinkLibrariesWithApp()");
    expect(result).toContain("androidResources {");
    expect(result).toContain("hermesCommand = new File(");
    expect(result).toContain("codegenDir = new File(");
    expect(project.readIos()).toBe(iosTemplate);
  });

  it("overrides the iOS CLI after environment files while preserving the native asset and Hermes bundle phase", async () => {
    const project = nativeProject();
    const original = project.parseIos();
    const [phaseId, originalPhase] = bundlePhase(original);
    const originalScript = JSON.parse(originalPhase.shellScript);
    await project.compile(["ios"]);
    const result = project.parseIos();
    const [resultId, resultPhase] = bundlePhase(result);
    const script = JSON.parse(resultPhase.shellScript);
    expect(resultId).toBe(phaseId);
    const override =
      '# t3code-native-federation\nexport CLI_PATH="$PROJECT_ROOT/scripts/federation-cli.cjs"\nexport BUNDLE_COMMAND="bundle-mf-host"\n';
    expect(script.match(/# t3code-native-federation/g)).toHaveLength(1);
    expect(script.replace(override, "")).toBe(originalScript);
    expect(script.indexOf(override)).toBeGreaterThan(
      script.lastIndexOf('source "$SRCROOT/.xcode.env.local"'),
    );
    expect(script.indexOf(override)).toBeGreaterThan(
      script.indexOf('source "$SRCROOT/.xcode.env.updates"'),
    );
    expect(script.indexOf(override)).toBeLessThan(script.indexOf("/scripts/react-native-xcode.sh"));
    expect(script).toContain("export SKIP_BUNDLING=1");
    expect(script).toContain("require('expo/scripts/resolveAppEntry')");
    // Expo's React Native phase still owns asset copying, Hermes compilation and source maps.
    // The project, resource phases, input/output paths and build configurations are unchanged.
    const expectedProject = structuredClone(original.hash.project);
    expectedProject.objects.PBXShellScriptBuildPhase[phaseId].shellScript = resultPhase.shellScript;
    expect(result.hash.project).toEqual(expectedProject);
    expect(project.readAndroid()).toBe(androidTemplate);
  });

  it("remains idempotent when Expo prebuild evaluates the registered plugin again", async () => {
    const project = nativeProject();
    await project.compile();
    const once = { android: project.readAndroid(), ios: project.readIos() };
    await project.compile();
    expect({ android: project.readAndroid(), ios: project.readIos() }).toEqual(once);
    expect(once.android.match(/t3code-native-federation/g)).toHaveLength(1);
    expect(
      JSON.parse(bundlePhase(project.parseIos())[1].shellScript).match(/t3code-native-federation/g),
    ).toHaveLength(1);
  });

  it.each(["cliFile", "bundleCommand"])(
    "fails prebuild if Expo removes the Android %s anchor",
    async (setting) => {
      const android = androidTemplate
        .split("\n")
        .filter((line) => !new RegExp(`^\\s*${setting}\\s*=`).test(line))
        .join("\n");
      const project = nativeProject({ android });
      await expect(project.compile(["android"])).rejects.toThrow(
        /Android bundle settings are missing/,
      );
      expect(project.readAndroid()).toBe(android);
    },
  );

  it("fails prebuild instead of applying Groovy replacements to an unsupported Kotlin template", async () => {
    const project = nativeProject({ kotlin: true });
    await expect(project.compile(["android"])).rejects.toThrow(/Groovy build template/);
    expect(project.readAndroid()).toBe(androidTemplate);
  });

  it("fails prebuild if the named iOS bundle phase has been removed", async () => {
    const project = nativeProject();
    const xcode = project.parseIos();
    const [, phase] = bundlePhase(xcode);
    phase.name = '"A different native build step"';
    NodeFS.writeFileSync(project.iosPath, xcode.writeSync());
    const before = project.readIos();
    await expect(project.compile(["ios"])).rejects.toThrow(
      /Cannot find the React Native Xcode bundle phase/,
    );
    expect(project.readIos()).toBe(before);
  });

  it("fails prebuild if the iOS native bundler command has changed", async () => {
    const project = nativeProject();
    const xcode = project.parseIos();
    const [, phase] = bundlePhase(xcode);
    phase.shellScript = JSON.stringify(
      JSON.parse(phase.shellScript).replace(
        "/scripts/react-native-xcode.sh",
        "/scripts/changed-build-command.sh",
      ),
    );
    NodeFS.writeFileSync(project.iosPath, xcode.writeSync());
    const before = project.readIos();
    await expect(project.compile(["ios"])).rejects.toThrow(
      /React Native Xcode bundle phase is missing/,
    );
    expect(project.readIos()).toBe(before);
  });
});
