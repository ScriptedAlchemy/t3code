import type { PullRequestCodeViewProps } from "@t3tools/plugin-api/ui";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import selection from "../../../packages/plugin-pr-lens/examples/selection.json";
import graph from "../../../packages/plugin-pr-lens/examples/review.graph.json";
import { initializeFederatedUiPlugins } from "~/federation/uiPlugins";
import { createTestFederationHost } from "./federationHost";
import { render } from "./render";

it("opens a head line and a base file directly from an independently built diagram", async () => {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: installed.dispose };
  const view = installed.registry.getSnapshot().pullRequestCodeViews[0];
  if (!view) throw new Error("PR Lens did not register its review layout");
  const revealLocation = vi.fn(async () => ({ status: "accepted" as const }));
  const revision = graph.provenance.head.sha;
  await using screen = await render(
    <view.Component
      url={graph.provenance.pullRequest.url}
      environmentId="review"
      headOid={revision}
      commitOid={null}
      headChecks={null}
      locale="en"
      files={[]}
      hasMoreFiles={false}
      reviewThreadsTruncated={false}
      onRevealFile={() => {}}
      revealLocation={revealLocation}
      readRevisionFile={async () => ({ status: "ok", revision, text: JSON.stringify(graph) })}
    />,
  );
  await screen.getByRole("button", { name: "Load from revision" }).click();
  const diagram = screen.getByRole("region", { name: "Architecture diagram" });
  await diagram.getByRole("button", { name: /Invoice handler/i }).click();
  expect(revealLocation).toHaveBeenLastCalledWith("src/invoice.ts", { side: "right", line: 12 });
  await screen.getByRole("button", { name: "Back to map" }).click();
  const removed = diagram.getByRole("button", { name: /Inline mailer/i });
  (removed.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(revealLocation).toHaveBeenLastCalledWith("src/legacy-mailer.ts", undefined);
});

async function openLens(
  graph: typeof import("../../../packages/plugin-pr-lens/examples/review.graph.json"),
  revealLocation: PullRequestCodeViewProps["revealLocation"],
  hostHead = graph.provenance.head.sha,
) {
  createTestFederationHost();
  const installed = await initializeFederatedUiPlugins(selection);
  using _plugins = { [Symbol.dispose]: installed.dispose };
  const view = installed.registry.getSnapshot().pullRequestCodeViews[0];
  if (!view) throw new Error("PR Lens did not register its review layout");
  const screen = await render(
    <view.Component
      url={graph.provenance.pullRequest.url}
      environmentId="review"
      headOid={hostHead}
      commitOid={null}
      headChecks={null}
      locale="en"
      files={[]}
      hasMoreFiles={false}
      reviewThreadsTruncated={false}
      onRevealFile={() => {}}
      revealLocation={revealLocation}
      readRevisionFile={async () => ({
        status: "ok",
        revision: hostHead,
        text: JSON.stringify(graph),
      })}
    />,
  );
  await screen.getByRole("button", { name: "Load from revision" }).click();
  return screen;
}

it("reports a host that cannot open a diagram location instead of failing silently", async () => {
  const revealLocation = vi.fn(async () => ({ status: "invalid-line" as const }));
  await using screen = await openLens(graph, revealLocation);
  await screen
    .getByRole("region", { name: "Architecture diagram" })
    .getByRole("button", { name: "Delivery worker" })
    .click();
  expect(revealLocation).toHaveBeenLastCalledWith("src/worker.ts", { side: "right", line: 3 });
  await expect
    .element(screen.getByRole("status").filter({ hasText: "unavailable in the current diff" }))
    .toBeVisible();
});

it("sends file-only jumps for every side when the graph names another revision", async () => {
  const revealLocation = vi.fn(async () => ({ status: "accepted" as const }));
  await using screen = await openLens(
    graph,
    revealLocation,
    "3333333333333333333333333333333333333333",
  );
  const diagram = screen.getByRole("region", { name: "Architecture diagram" });
  await diagram.getByRole("button", { name: "Invoice handler" }).click();
  await userEvent.keyboard("{Escape}{Tab}{Space}");
  expect(revealLocation.mock.calls).toEqual([
    ["src/invoice.ts", undefined],
    ["src/worker.ts", undefined],
  ]);
  await screen.getByRole("button", { name: "Back to map" }).click();
  await screen.getByText("Source locations").click();
  // The list names a file-only jump by its path alone; a trusted line would read `:7`.
  await expect
    .element(
      screen.getByRole("button", { name: "Inline mailer src/legacy-mailer.ts", exact: true }),
    )
    .toBeInTheDocument();
});

it("anchors the overlay to the renderer's atlas and follows each lens", async () => {
  const revealLocation = vi.fn(async () => ({ status: "accepted" as const }));
  await using screen = await openLens(graph, revealLocation);
  const diagram = screen.getByRole("region", { name: "Architecture diagram" });
  const image = (await diagram.getByRole("img").element()).getBoundingClientRect();
  const worker = (
    await diagram.getByRole("button", { name: "Delivery worker" }).element()
  ).getBoundingClientRect();
  // The atlas places the worker card at x 456..828 of 860 and y 196..248 of 388.
  expect((worker.left - image.left) / image.width).toBeCloseTo(456 / 860, 2);
  expect((worker.top - image.top) / image.height).toBeCloseTo(196 / 388, 2);
  expect(worker.width / image.width).toBeCloseTo(372 / 860, 2);
  expect(worker.height / image.height).toBeCloseTo(52 / 388, 2);

  await screen.getByRole("button", { name: "Data flow" }).click();
  const flow = screen.getByRole("region", { name: "Data flow diagram" });
  await flow.getByRole("button", { name: "Delivery requested" }).click();
  expect(revealLocation).toHaveBeenLastCalledWith("src/invoice.ts", { side: "right", line: 12 });
  await expect
    .element(flow.getByRole("button", { name: "Invoice handler" }))
    .not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Back to map" }).click();
  await screen.getByRole("button", { name: "Data model" }).click();
  await screen
    .getByRole("region", { name: "Data model diagram" })
    .getByRole("button", { name: "Delivery attempts" })
    .click();
  expect(revealLocation).toHaveBeenLastCalledWith("db/0042_delivery_attempts.sql", {
    side: "right",
    line: 4,
  });
});
