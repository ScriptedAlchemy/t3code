import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import type { RstestConfig } from "@rstest/core";
import { define } from "rstack";
import { defineInlineProject } from "rstack/test";

import { sharedConfig, sharedTest } from "../../rstack.shared.ts";

const reactTests = [
  "src/features/connection/LinkedEnvironmentsList.test.tsx",
  "src/features/home/home-list-options.test.tsx",
  "src/state/entities.test.tsx",
  "src/features/external-history/ExternalHistoryRouteScreen.test.tsx",
  "src/features/browser/LocalPreviewRouteScreen.test.tsx",
  "src/features/previews/PluginPreviewFrame.test.tsx",
  "src/features/plugins/PluginRuntimeView.test.tsx",
  "src/features/plugins/useDraftThumbnails.test.tsx",
  "src/features/plugins/useScreenWorld.test.tsx",
  "src/features/settings/ReadAloudSection.test.tsx",
  "src/features/threads/ThreadGuestShareSheet.test.tsx",
  "src/features/threads/useSubmitAfterNativeImages.test.tsx",
  "src/features/threads/useHandoffProject.test.tsx",
  "src/features/threads/useThreadPluginActions.test.tsx",
  "src/features/threads/useSidebarCollection.test.tsx",
  "src/features/threads/git/GitBranchesSheet.test.tsx",
  "src/features/threads/git/GitConfirmSheet.test.tsx",
  "src/features/threads/git/GitCommitSheet.test.tsx",
  "src/features/threads/new-task-flow-provider.test.tsx",
  "src/features/layout/workspace/workspace-tabs-state.test.ts",
  "src/state/use-thread-pr.demand.test.tsx",
  "src/features/threads/git/GitBranchesSheet.occupancy.test.tsx",
  "src/features/threads/git/GitBranchesSheet.pagination.test.tsx",
  "src/features/files/useFileTreeEntries.test.tsx",
  "src/features/files/source-file-document.test.ts",
  "src/features/projects/AddProjectScreen.test.ts",
  "src/lib/useMediaVideoPlayback.test.tsx",
  "src/features/pull-requests/usePullRequestEnvironmentFallback.test.tsx",
  "src/lib/filePreview.test.ts",
  "src/features/threads/thread-inspector-navigation.test.tsx",
  "src/features/diffs/nativeReviewDiffSurface.test.tsx",
  "src/features/pull-requests/usePullRequestDiff.test.tsx",
  "src/features/review/reviewFileVisibility.test.tsx",
  "src/components/ui/Dialog.android.test.tsx",
  "src/features/files/FileCodeRelationships.test.tsx",
  "src/features/pull-requests/usePullRequestList.test.tsx",
  "src/features/pull-requests/usePullRequestLiveChecks.test.tsx",
  "src/features/pull-requests/PullRequestInlineCommentScreen.test.tsx",
  "src/components/ui/AppBar.android.test.tsx",
  "src/components/ui/AppBar.test.tsx",
  "src/components/ui/ownedMenu.test.tsx",
  "src/components/ui/SearchField.test.tsx",
  "src/features/files/ZipArchiveView.test.tsx",
  "src/features/files/WorkspaceFileWebPreview.test.tsx",
  "src/features/pull-requests/guide/useReviewGuide.test.tsx",
  "src/features/settings/SettingsServerControlsRouteScreen.test.tsx",
  "src/features/settings/SkillsLibrarySettings.test.tsx",
  "src/features/settings/SettingsScheduledTasksRouteScreen.test.tsx",
  "src/features/threads/ThreadMarkdownImage.test.tsx",
  "src/components/ui/FilePreviewSession.test.tsx",
  "src/features/threads/UsageLimitRecoveryCard.test.tsx",
  "src/features/threads/NewTaskDraftRouteScreen.test.tsx",
  "src/native/NativeHeaderToolbar.test.tsx",
  "src/components/ComposerEditor.ios.test.tsx",
  "src/native/V5StackHeader.ios.test.tsx",
  "src/native/createV5StackNavigator.ios.test.tsx",
  "src/native/useRetryingImageSource.test.tsx",
  "src/state/queries.debounce.test.tsx",
  "src/state/use-vcs-action-state.test.tsx",
  "src/features/terminal/useTerminalExitNavigation.test.tsx",
  "src/features/threads/use-composer-command-menu.select.test.tsx",
  "src/features/threads/ThreadScreenHost.test.tsx",
  "src/features/threads/useThreadList.test.tsx",
  "src/features/home/home-route-visibility.test.tsx",
  "src/features/connection/ConnectionsNewRouteScreen.test.tsx",
  "src/features/devices/device-stream.browser.test.ts",
  "src/features/keyboard/keyboardControllerState.test.tsx",
  "src/features/usage/useResetCredit.test.tsx",
  "src/widgets/SubscriptionUsageCoordinator.test.tsx",
  "src/federation/NativePluginScreen.test.tsx",
  "src/federation/nativeFixture.test.tsx",
];

const fromMobile = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));
const require = NodeModule.createRequire(import.meta.url);
const expoLinkingPackage = require.resolve("expo-linking/package.json");
const resolve = {
  ...sharedTest.resolve,
  alias: {
    ...sharedTest.resolve.alias,
    // The testing entry renders English without loading React Native.
    "gt-react-native$": require.resolve("gt-react-native/testing"),
    // Workspace selection mocks the same peer that Expo Linking resolves for createURL.
    "expo-modules-core$": NodeModule.createRequire(expoLinkingPackage).resolve("expo-modules-core"),
  },
};
const externals: NonNullable<NonNullable<RstestConfig["output"]>["externals"]> = [
  {
    "react-native": "commonjs react-native",
    "expo-paste-input": "commonjs expo-paste-input",
    "react-native-image-viewing": "commonjs react-native-image-viewing",
  },
  ({ request }, callback) => {
    // React Native's Flow internals must stay lazy so component mocks can intercept their entry.
    if (request?.startsWith("react-native/")) {
      callback(undefined, `commonjs ${request}`);
    } else {
      callback();
    }
  },
];
const swc = { jsc: { transform: { react: { runtime: "automatic" as const } } } };
const sourceRoot = fromMobile("./src/").replaceAll("\\", "/");
// The native federation fixture is Metro source, with JSX in .js files.
const nativeFixtureRoot = fromMobile("../../scripts/fixtures/native-federation/").replaceAll(
  "\\",
  "/",
);
const testPlatform = process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios";
const nativeSetup = "./src/i18n/testing.ts";
const runnerSetup = [
  "../../packages/shared/src/testing/providerEnv.ts",
  "../../packages/shared/src/testing/gitEnv.ts",
];

const usesReleaseCompiler = (resource: string) => {
  const file = resource.replaceAll("\\", "/");
  return (
    (file.startsWith(nativeFixtureRoot) && file.endsWith(".js")) ||
    (file.startsWith(sourceRoot) && /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  );
};

define.extends([sharedConfig]);
define.test({
  projects: [
    defineInlineProject({
      ...sharedTest,
      name: "mobile",
      include: ["**/*.test.{ts,tsx,mjs}"],
      exclude: ["**/node_modules/**", ...reactTests],
      setupFiles: [nativeSetup, "../../packages/shared/src/testing/longTempDir.ts", ...runnerSetup],
      resolve,
      source: { assetsInclude: [/\.xml$/] },
      output: { externals, bundleDependencies: true },
      tools: { swc },
    }),
    defineInlineProject({
      ...sharedTest,
      name: "mobile-react",
      include: reactTests,
      setupFiles: [nativeSetup, ...runnerSetup],
      // Native components mock React Native and render through react-dom in these tests.
      testEnvironment: { name: "jsdom", prebundle: false },
      resolve,
      source: { assetsInclude: [/\.xml$/] },
      output: { externals },
      tools: {
        swc,
        bundlerChain(chain) {
          chain.module
            .rule("mobile-release-react-compiler")
            .test(usesReleaseCompiler)
            .enforce("pre")
            .use("babel")
            .loader(fromMobile("./test/release-babel-loader.cjs"))
            .options({ platform: testPlatform });
        },
      },
    }),
  ],
});
