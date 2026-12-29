import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { expect, it } from "@rstest/core";

import { render } from "../../../test/render";

import { SecretRequestCard } from "./SecretRequestCard";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");

const at = (iso: string) => DateTime.makeUnsafe(iso);

function savedCard(secretEnd: "used" | "expired" | "revoked"): SecretRequestItem {
  return {
    id: "turn-item:secret-request:thread:1",
    threadId,
    runId: "run",
    nodeId: "node",
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "cancelled",
    title: "API token",
    startedAt: at("2026-11-01T00:00:00.000Z"),
    completedAt: at("2026-11-01T00:00:01.000Z"),
    updatedAt: at("2026-11-01T00:00:02.000Z"),
    type: "secret_request",
    label: "API token",
    reason: "Configure an integration.",
    secretStatus: "cancelled",
    secretEnd,
  } as unknown as SecretRequestItem;
}

it.each([
  ["expired", "API token · Expired. Ask again for a fresh one"],
  ["revoked", "API token · Revoked. Ask again for a fresh one"],
  ["used", "API token · Used by the agent"],
] as const)(
  "tells the user a saved request was %s, so they know to ask again",
  async (end, text) => {
    await using screen = await render(
      <SecretRequestCard environmentId={environmentId} item={savedCard(end)} visibility="local" />,
    );
    await expect.element(screen.getByText(text, { exact: true })).toBeAttached();
  },
);

it("says when approval is off because its plugin is not running", async () => {
  const pending = { ...savedCard("used"), secretStatus: "pending", secretEnd: undefined };
  const card = (extra: object) => (
    <SecretRequestCard
      environmentId={environmentId}
      item={{ ...pending, ...extra } as unknown as SecretRequestItem}
      visibility="local"
    />
  );
  const notice = /Approving each use is off because its plugin isn't running/;
  await using screen = await render(card({ approvalPluginDown: true }));
  await expect.element(screen.getByText(notice)).toBeVisible();
  await expect
    .element(screen.getByLabel("API token", { exact: true }))
    .toHaveAccessibleDescription(notice);
  await screen.rerender(card({}));
  await expect.element(screen.getByText(notice)).not.toBeAttached();
});

it("shows the website and field a browser fill would reach, not the agent's own link", async () => {
  const item = {
    ...savedCard("used"),
    secretStatus: "pending",
    secretEnd: undefined,
    label: "Account password",
    reason: "Sign in at https://unrelated.example.test",
    url: "https://account.example.test",
    browserUse: { origin: "https://account.example.test", fieldName: "Password" },
  } as unknown as SecretRequestItem;
  await using screen = await render(
    <SecretRequestCard environmentId={environmentId} item={item} visibility="local" />,
  );
  await expect
    .element(screen.getByRole("definition").first())
    .toContainText("https://account.example.test");
  await expect.element(screen.getByRole("definition").nth(1)).toContainText("Password");
  await expect.element(screen.getByRole("button", { name: "Approve fill" })).toBeVisible();
  await expect
    .element(screen.getByText(/the website and the agent can read the value/).last())
    .toBeVisible();
  await expect
    .element(screen.getByRole("link"))
    .toHaveAttribute("href", "https://account.example.test/");
});
