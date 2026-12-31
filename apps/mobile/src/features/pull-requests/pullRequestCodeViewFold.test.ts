import { describe, expect, it } from "@rstest/core";
import {
  pluginRuntimeContributions,
  pluginRuntimeKind,
} from "@t3tools/client-runtime/pluginRuntime/contributions";
import { pullRequestListKey } from "@t3tools/client-runtime/pull-request-list";
import { PLUGIN_SURFACE_HOSTS } from "@t3tools/plugin-api/surface-parity";

import { androidWorkspaceDestinationAnimation } from "../../lib/android-workspace-navigation";
import { deriveDeviceType } from "../../lib/device-type";
import { deriveLayout } from "../../lib/layout";
import type { NativeLayoutMetrics } from "../../lib/reserved-regions";
import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes";
import { selectedPullRequestKey } from "./pullRequestSelection";

// Poses reported by the iOS 27.1 iPhone Duo simulator, as in device-type.test.ts.
const folded: NativeLayoutMetrics = {
  width: 466,
  height: 678,
  hasHinge: true,
  horizontalSizeClass: "compact",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 34, left: 0, right: 84 },
  reservedRegions: [],
};
const unfoldedPortrait: NativeLayoutMetrics = {
  width: 669,
  height: 951,
  hasHinge: true,
  horizontalSizeClass: "regular",
  verticalBarEdge: "none",
  safeArea: { top: 82, bottom: 34, left: 0, right: 0 },
  reservedRegions: [{ kind: "occlusion", x: 535, y: 0, width: 134, height: 82 }],
};
const unfoldedLandscape: NativeLayoutMetrics = {
  ...unfoldedPortrait,
  width: 951,
  height: 669,
  safeArea: { top: 0, bottom: 21, left: 0, right: 0 },
  reservedRegions: [],
};

const release = (pluginId: string, localId: string, label: string, order: number) => ({
  format: 1,
  pluginId,
  releaseId: "1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  effectVersion: "4.0.0",
  contributions: [{ localId, kind: "pull-request.code-view", label, order }],
  artifacts: {
    web: {
      entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
      expose: "./ui",
    },
  },
});

// The params pullRequestParams() hands PullRequestCodeViewEntries' navigation.
const pr = {
  environmentId: "env-1",
  projectId: "project-1",
  repository: "acme/widgets",
  number: 42,
  host: "github.com",
};
const prKey = `env-1:${pullRequestListKey({ host: "github.com", repository: "acme/widgets", number: 42 })}`;

describe("PR code view review layouts on an iPhone Fold", () => {
  // Compact covers a folded Fold; expanded covers an unfolded one (surfaceParity PLUGIN_LAYOUTS).
  it.each([
    { pose: "folded", metrics: folded, device: "duo-folded", layout: "compact", split: false },
    {
      pose: "unfolded portrait",
      metrics: unfoldedPortrait,
      device: "duo-unfolded",
      layout: "expanded",
      split: true,
    },
    {
      pose: "unfolded landscape",
      metrics: unfoldedLandscape,
      device: "duo-unfolded",
      layout: "expanded",
      split: true,
    },
  ] as const)("offers and opens every review layout when $pose", (pose) => {
    const window = deriveLayout({
      width: pose.metrics.width,
      height: pose.metrics.height,
      nativeMetrics: pose.metrics,
      nativeWorkspace: true,
    });
    expect(deriveDeviceType({ isPad: false, metrics: pose.metrics })).toBe(pose.device);
    expect(window.variant === "compact" ? "compact" : "expanded").toBe(pose.layout);
    expect(window.usesSplitView).toBe(pose.split);

    // Both mobile clients mount the code view through the runtime, so neither pose loses it.
    expect(PLUGIN_SURFACE_HOSTS["pull-request.code-view"].mobile).toBe("web-runtime");
    expect(PLUGIN_SURFACE_HOSTS["pull-request.code-view"]["mobile-nitro"]).toBe("web-runtime");

    // The layouts offered match web's Review layout menu order, whatever the pose.
    const views = pluginRuntimeContributions({
      format: 1,
      plugins: [
        { enabled: true, release: release("t3/pr-lens", "diagrams", "PR Lens", 10) },
        { enabled: false, release: release("t3/off", "hidden", "Hidden", 0) },
        { enabled: true, release: release("t3/heat", "map", "Heat map", 5) },
      ],
    });
    expect(views.map(({ id }) => id)).toEqual(["t3/heat/map", "t3/pr-lens/diagrams"]);

    for (const view of views) {
      expect(pluginRuntimeKind(view)).toBe("pull-request.code-view");
      // What PullRequestCodeViewEntries navigates to for each layout.
      const route = {
        key: `code-view-${view.id}`,
        name: PLUGIN_RUNTIME_ROUTES["pull-request.code-view"],
        params: { ...pr, contributionId: view.id, title: view.title },
      };
      expect(route.name).toBe("PullRequestCodeView");
      const routes = [
        { key: "home", name: "Home" },
        { key: "pr", name: "PullRequest", params: pr },
        route,
      ];
      // The sidebar keeps the pull request selected while its layout covers the detail pane.
      expect(selectedPullRequestKey({ routes, index: routes.length - 1 })).toBe(prKey);
      // The layout pushes over the pull request in the pane instead of replacing it, so Back
      // returns to the PR in both poses.
      expect(androidWorkspaceDestinationAnimation(route, routes, window.usesSplitView)).toBe(
        undefined,
      );
      expect(androidWorkspaceDestinationAnimation(routes[1]!, routes, window.usesSplitView)).toBe(
        window.usesSplitView ? "none" : undefined,
      );
    }
  });
});
