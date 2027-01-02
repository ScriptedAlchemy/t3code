import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@rstest/core";

import {
  formatMessageWithProvenance,
  liveMessagePurpose,
  messageProvenance,
} from "./messageProvenance.ts";

const parent = ThreadId.make("parent");
const sender = { environmentId: EnvironmentId.make("remote"), threadId: parent, title: "Parent" };
const agent = { createdBy: "agent", creationSource: "mcp" } as const;
const child = {
  lineage: { parentThreadId: parent, relationshipToParent: "subagent" as const },
};
const remote = {
  lineage: { parentThreadId: null, relationshipToParent: null },
  delegatedFrom: sender,
};

it("names the plugin whose wake a message is, and calls it no instruction of the user", () => {
  const message = {
    createdBy: "agent",
    creationSource: "server",
    notification: { source: { kind: "plugin", pluginId: "t3/example" } },
  } as const;
  const text = formatMessageWithProvenance("Go on.", messageProvenance(message));
  expect(text).toMatch(
    /^\[T3 message source: plugin "t3\/example"\]\nThis is not a direct message/,
  );
});

it.each([
  ["parent", { ...agent, senderThreadId: parent }, child, "delegated-assignment"],
  ["other thread", { ...agent, senderThreadId: ThreadId.make("peer") }, child, undefined],
  [
    "fork",
    { ...agent, senderThreadId: parent },
    { lineage: { ...child.lineage, relationshipToParent: "fork" as const } },
    undefined,
  ],
  ["parent notification", { ...agent, senderThreadId: parent, notification: {} }, child, undefined],
  [
    "remote parent",
    { ...agent, linkedSender: { ...sender, fromOriginatingLink: true } },
    remote,
    "delegated-assignment",
  ],
  [
    "conflicting sender identities",
    { ...agent, senderThreadId: parent, linkedSender: { ...sender, fromOriginatingLink: true } },
    remote,
    undefined,
  ],
  ["unverified remote sender", { ...agent, linkedSender: sender }, remote, undefined],
  [
    "different environment",
    {
      ...agent,
      linkedSender: {
        ...sender,
        fromOriginatingLink: true,
        environmentId: EnvironmentId.make("other"),
      },
    },
    remote,
    undefined,
  ],
  ["local ID matching a remote parent", { ...agent, senderThreadId: parent }, remote, undefined],
  [
    "human-authored schedule",
    { createdBy: "user", creationSource: "web", scheduledTaskId: "task" },
    child,
    "scheduled-task",
  ],
  ["agent-authored schedule", { ...agent, scheduledTaskId: "task" }, child, "scheduled-task"],
  [
    "scheduled task with a peer sender",
    { ...agent, scheduledTaskId: "task", senderThreadId: parent },
    child,
    undefined,
  ],
] as const)("%s receives its live message purpose", (_label, message, thread, expected) => {
  const purpose = liveMessagePurpose(message, thread);
  expect(purpose).toBe(expected);
  const text = formatMessageWithProvenance(
    "Inspect the diff.",
    messageProvenance(message),
    purpose,
  );
  if (expected === "scheduled-task")
    expect(text).toContain("T3 started this turn to run a scheduled task.");
  if (expected === undefined) expect(text).toContain("collaborator report or system event");
});

it("tells an agent asked from another machine which one it runs on", () => {
  const message = { ...agent, linkedSender: { ...sender, receiverLabel: "Box" } };
  expect(formatMessageWithProvenance("Hi", messageProvenance(message))).toContain(
    'You are running on "Box", not on that environment.',
  );
});
