import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  NativeInputAccessAction,
  NativeInputAccessStatus,
} from "@t3tools/contracts/nativeInputAccess";
import { useState } from "react";
import { expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import { render } from "../../../test/render";
import { NativeInputAccessDetails, type NativeInputPluginState } from "./NativeInputAccessSettings";

// The catalog's name for the plugin whose page shows these details.
const title = "Mac Windows";
const executionHost = {
  environmentId: EnvironmentId.make("env"),
  id: "a".repeat(64),
  name: "studio",
};

/** Applies each action as the server would and records what the dialog sent. */
function Host({ requests }: { readonly requests: Array<NativeInputAccessAction> }) {
  const [status, setStatus] = useState<NativeInputAccessStatus>({
    executionHost,
    companion: "installed",
    access: null,
    os: { state: "missing", permissions: ["accessibility"] },
  });
  return (
    <NativeInputAccessDetails
      title={title}
      canGrant
      status={status}
      busy={false}
      onRun={(input) => {
        requests.push(input);
        if (input.action === "enable")
          setStatus({
            ...status,
            access: { id: "initial", level: "full", grantedAt: "2026-12-20T00:00:00Z" },
          });
        if (input.action === "set-level" && status.access)
          setStatus({ ...status, access: { ...status.access, id: "updated", level: input.level } });
        if (input.action === "revoke") setStatus({ ...status, access: null });
      }}
    />
  );
}

it("turns on full access once for the named Mac, then restricts and revokes it", async () => {
  const requests: Array<NativeInputAccessAction> = [];
  await using _screen = await render(<Host requests={requests} />);

  const enable = page.getByRole("button", { name: "Turn on full access for studio" });
  await expect.element(enable).toBeVisible();
  await expect
    .element(page.getByText(/capture the window they choose and click in it/))
    .toBeVisible();
  // Only the missing grant is listed. T3 Code explains it and never requests it.
  await expect
    .element(page.getByRole("listitem").filter({ hasText: "Accessibility" }))
    .toBeVisible();
  await expect.element(page.getByText("Screen Recording")).not.toBeAttached();

  await enable.click();
  expect(requests.at(-1)).toEqual({
    action: "enable",
    environmentId: executionHost.environmentId,
    executionHost: executionHost.id,
  });
  await expect.element(page.getByRole("radio", { name: /Full access/ })).toBeChecked();

  await page.getByRole("radio", { name: /Observe only/ }).click();
  expect(requests.at(-1)).toEqual({ action: "set-level", level: "observe" });
  await expect.element(page.getByRole("radio", { name: /Observe only/ })).toBeChecked();

  await page.getByRole("radio", { name: /Full access/ }).click();
  expect(requests.at(-1)).toEqual({
    action: "set-level",
    level: "full",
    executionHost: executionHost.id,
    environmentId: executionHost.environmentId,
    grantId: "updated",
  });
  await page.getByRole("button", { name: "Recheck" }).click();
  expect(requests.at(-1)).toEqual({ action: "status" });

  await page.getByRole("button", { name: "Turn off Computer Use access" }).click();
  expect(requests.at(-1)).toEqual({ action: "revoke" });
  await expect.element(enable).toBeVisible();
});

it("allows a settings-only connection to restrict, revoke and retry without offering full access", async () => {
  const requests: NativeInputAccessAction[] = [];
  const grant = { id: "grant", level: "full", grantedAt: "2026-12-20T00:00:00Z" } as const;
  const details = (
    access: NativeInputAccessStatus["access"],
    pendingRestriction?: NativeInputAccessStatus["pendingRestriction"],
  ) => (
    <NativeInputAccessDetails
      title={title}
      status={{
        executionHost,
        companion: "installed",
        os: { state: "ready" },
        access,
        ...(pendingRestriction && { pendingRestriction }),
      }}
      canGrant={false}
      busy={false}
      onRun={(input) => requests.push(input)}
    />
  );
  await using screen = await render(details(grant));
  await expect
    .element(
      page.getByText(
        /Change environment settings \(settings:write\).*Control native previews \(native:input\)/,
      ),
    )
    .toBeVisible();
  await page.getByRole("button", { name: "Observe only" }).click();
  await screen.rerender(details({ ...grant, level: "observe" }, "observe"));
  await expect.element(page.getByRole("radio", { name: /Full access/ })).not.toBeAttached();
  await expect.element(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Retry save" }).click();
  await page.getByRole("button", { name: "Turn off Computer Use access" }).click();
  await screen.rerender(details(null, "revoke"));
  await page.getByRole("button", { name: "Retry save" }).click();
  await screen.rerender(details(null));
  await expect
    .element(page.getByRole("button", { name: /Turn on full access/ }))
    .not.toBeAttached();
  expect(requests).toEqual([
    { action: "set-level", level: "observe" },
    { action: "set-level", level: "observe" },
    { action: "revoke" },
    { action: "revoke" },
  ]);
});

it("guides the user to the missing component or privacy pane on the execution Mac", async () => {
  const details = (
    companion: NativeInputAccessStatus["companion"],
    os: NativeInputAccessStatus["os"],
    plugin?: NativeInputPluginState,
  ) => (
    <NativeInputAccessDetails
      title={title}
      plugin={plugin}
      status={{ executionHost, companion, os, access: null }}
      canGrant
      busy={false}
      onRun={() => {}}
    />
  );
  const missing = { state: "unknown", reason: "driver-not-installed" } as const;
  await using screen = await render(details("absent", missing));
  await expect.element(page.getByText(/^Unavailable$/)).toBeVisible();
  await expect.element(page.getByText(/is not installed on this Mac/)).not.toBeAttached();
  // The running server reports "disabled" after an uninstall too, and "absent" until the restart.
  const enable = page.getByRole("button", { name: /Turn on full access/ });
  await screen.rerender(details("disabled", missing, "absent"));
  await expect.element(page.getByText(/^Unavailable$/)).toBeVisible();
  await expect.element(enable).not.toBeAttached();
  await screen.rerender(details("absent", missing, "absent"));
  await expect.element(enable).not.toBeAttached();
  await screen.rerender(details("absent", missing, "disabled"));
  await expect.element(page.getByText(/^Enable the Mac Windows plugin/)).toBeVisible();
  await expect.element(enable).not.toBeAttached();
  await screen.rerender(details("absent", missing, "enabled"));
  await expect.element(page.getByText(/Restart T3 Code to use/)).toBeVisible();
  await expect.element(enable).toBeVisible();
  await screen.rerender(
    details("installed", { state: "unknown", reason: "companion-unavailable" }),
  );
  await expect.element(page.getByText(/plugin could not load/)).toBeVisible();
  await screen.rerender(details("installed", missing));
  await expect
    .element(page.getByText(/^Mac Windows's helper app is not installed on this Mac/))
    .toBeVisible();
  await expect.element(page.getByText(/Install and enable/)).not.toBeAttached();
  await screen.rerender(details("installed", { state: "unknown", reason: "driver-unavailable" }));
  await expect
    .element(page.getByText(/^Mac Windows's helper did not start on this Mac/))
    .toBeVisible();
  await screen.rerender(
    details("installed", { state: "missing", permissions: ["event-synthesizing"] }),
  );
  const permissions = screen.getByRole("region", { name: "macOS permissions" });
  await expect.element(permissions.getByText(/Accessibility/)).toBeVisible();
  await expect
    .element(permissions.getByText(/Screen Recording|Event Synthesizing/))
    .not.toBeAttached();
  await screen.rerender(
    details("installed", {
      state: "missing",
      permissions: ["screen-recording", "event-synthesizing", "accessibility"],
    }),
  );
  await expect.element(permissions.getByText(/Screen Recording/)).toBeVisible();
  await expect.element(permissions.getByText(/Accessibility/)).toBeVisible();
  await expect.element(permissions.getByRole("listitem")).toHaveCount(2);
});
