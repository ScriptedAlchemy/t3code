import "~/index.css";

import type { ServerFeaturePlugin } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { FeatureStartupRows } from "./FeatureStartupRows";
import { featureKey } from "../../federation/unloadedFeatures";

const plugin = (
  name: string,
  startup?: NonNullable<ServerFeaturePlugin["startup"]>,
): ServerFeaturePlugin => ({
  pluginId: `example/${name}`,
  title: `${name} page`,
  releaseId: "one",
  hostApiVersion: "29",
  operations: [],
  available: !startup,
  ...(startup && { startup }),
});

it("offers only the action that can bring each plugin back", async () => {
  const late = plugin("Late");
  const onRetry = vi.fn();
  const onReload = vi.fn();
  await using _screen = await render(
    <FeatureStartupRows
      plugins={[
        plugin("Flaky", { status: "failed", phase: "activate", canRetry: true }),
        plugin("Broken", { status: "failed", phase: "load", canRetry: false }),
        late,
        plugin("Ready"),
      ]}
      unloaded={new Set([featureKey(late)])}
      busy={false}
      onRetry={onRetry}
      onReload={onReload}
    />,
  );

  await expect.element(page.getByText("Flaky page")).toBeVisible();
  await expect.element(page.getByText("example/Flaky")).toBeVisible();
  await expect
    .element(page.getByText("Did not start. Restart T3 Code to try again."))
    .toBeVisible();
  await expect.element(page.getByText("Ready page")).not.toBeInTheDocument();

  // One button each: a plugin whose code failed to load gets none.
  expect(page.getByRole("button").elements()).toHaveLength(2);
  await page.getByRole("button", { name: "Try again: Flaky page", exact: true }).click();
  expect(onRetry).toHaveBeenCalledExactlyOnceWith("example/Flaky");
  await page.getByRole("button", { name: "Reload to use Late page", exact: true }).click();
  expect(onReload).toHaveBeenCalledOnce();
});
