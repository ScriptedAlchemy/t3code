import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";

import { SecretRequestCard } from "./SecretRequestCard";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");

function savedCard(secretEnd: "used" | "expired" | "revoked") {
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
    startedAt: "2026-11-01T00:00:00.000Z",
    completedAt: "2026-11-01T00:00:01.000Z",
    updatedAt: "2026-11-01T00:00:02.000Z",
    type: "secret_request" as const,
    label: "API token",
    reason: "Configure an integration.",
    secretStatus: "cancelled" as const,
    secretEnd,
  };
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
    await expect.element(screen.getByText(text, { exact: true })).toBeInTheDocument();
  },
);
