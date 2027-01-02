import * as NodeURL from "node:url";
import { rspack, type RsbuildPlugin } from "@rsbuild/core";
import { defineInlineProject } from "rstack/test";

import { browserProject } from "../rstack.browser";
import { pluginHostFixture } from "./pluginHostFixture";

const fromTest = (path: string) => NodeURL.fileURLToPath(new URL(path, import.meta.url));

function fixturePublicDir(path: string): RsbuildPlugin {
  return {
    name: "t3code:fixture-public-dir",
    setup(api) {
      api.modifyRsbuildConfig((config) => {
        config.server ??= {};
        config.server.publicDir = { name: fromTest(path), copyOnBuild: false };
      });
    },
  };
}

const composerDriver: RsbuildPlugin = {
  name: "t3code:composer-test-environment",
  setup(api) {
    api.modifyRspackConfig((config) => {
      config.plugins ??= [];
      config.plugins.push(
        new rspack.NormalModuleReplacementPlugin(/^\.\/driver\.ts$/, (module) => {
          if (
            /[\\/]client-runtime[\\/]src[\\/]connection[\\/]layer\.ts$/.test(
              module.contextInfo.issuer,
            )
          ) {
            module.request = fromTest("./composer-ui.driver.ts");
          }
        }),
      );
    });
  },
};

const composerBrowser = {
  ...browserProject,
  plugins: [...(browserProject.plugins ?? []), composerDriver],
};

export const composerFederationProject = defineInlineProject({
  ...composerBrowser,
  name: "composer-federation",
  include: [
    "test/composer-ui.browser.test.tsx",
    "test/composer-context.browser.test.tsx",
    "test/HostWorkspacePanel.browser.test.tsx",
    "test/plugin-navigation.browser.test.tsx",
    "test/plugin-screen-request.browser.test.tsx",
    "test/plugin-search.browser.test.tsx",
    "test/plugin-settings-navigation.browser.test.tsx",
    "test/plugin-scene-continuity.browser.test.tsx",
    "test/plugin-screen-view.browser.test.tsx",
    "test/workspace-source.browser.test.tsx",
    "test/follow-ui.browser.test.tsx",
    "test/secret-provider-dialog.browser.test.tsx",
    "test/read-aloud-secret-source.browser.test.tsx",
  ],
});

export const toolbarFederationProject = defineInlineProject({
  ...composerBrowser,
  name: "browser-toolbar-federation",
  include: ["test/browser-toolbar.browser.test.tsx"],
  setupFiles: [...(composerBrowser.setupFiles ?? []), fromTest("./browser-toolbar.setup.ts")],
  plugins: [
    ...composerBrowser.plugins,
    fixturePublicDir("../../../examples/plugin-browser-action/dist/federation/web"),
  ],
});

export const featureFederationProject = defineInlineProject({
  ...composerBrowser,
  name: "feature-federation",
  include: [
    "test/feature-ui.browser.test.tsx",
    "test/feature-layout.browser.test.tsx",
    "test/feature-thread-policy.browser.test.tsx",
    "test/feature-defaults.browser.test.tsx",
    "test/feature-transaction.browser.test.tsx",
    "test/feature-index.browser.test.tsx",
    "test/feature-scoring.browser.test.tsx",
  ],
});

export const webServicesFederationProject = defineInlineProject({
  ...composerBrowser,
  name: "feature-web-services",
  include: ["test/feature-web-services.browser.test.tsx"],
  plugins: [
    ...composerBrowser.plugins,
    fixturePublicDir("../../../examples/plugin-thread-context/dist/web-services"),
  ],
});

export const providerFederationProject = defineInlineProject({
  ...browserProject,
  name: "federation",
  include: ["test/federation.browser.test.ts", "test/provider-plugin.browser.test.ts"],
  setupFiles: [],
});

export const pluginHostFederationProject = defineInlineProject({
  ...composerBrowser,
  name: "plugin-host",
  include: ["test/plugin-host.browser.test.tsx"],
  plugins: [...composerBrowser.plugins, pluginHostFixture()],
});
