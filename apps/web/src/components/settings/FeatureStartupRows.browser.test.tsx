import "~/index.css";

import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { render } from "../../../test/render";
import { FeatureStartupRows } from "./FeatureStartupRows";
import { featureKey } from "../../federation/unloadedFeatures";
import { within } from "@testing-library/dom";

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
  const onRetry = rs.fn();
  const onReload = rs.fn();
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
  await expect.element(page.getByText("Ready page")).not.toBeAttached();

  // One button each: a plugin whose code failed to load gets none.
  expect(within(document.body).queryAllByRole("button")).toHaveLength(2);
  await page.getByRole("button", { name: "Try again: Flaky page", exact: true }).click();
  expect(onRetry).toHaveBeenCalledExactlyOnceWith("example/Flaky");
  await page.getByRole("button", { name: "Reload to use Late page", exact: true }).click();
  expect(onReload).toHaveBeenCalledOnce();
});
