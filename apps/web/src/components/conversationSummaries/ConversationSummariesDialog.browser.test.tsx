import "../../index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  conversationSummarySourceKey,
  type ConversationSummary,
  type ConversationSummaryExpansion,
  type ConversationSummaryList,
  type ConversationSummaryListInput,
} from "@t3tools/contracts";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import { render } from "../../../test/render";

const state = rs.hoisted(() => ({
  config: null as unknown,
  list: null as unknown,
  expand: null as unknown,
  lists: [] as { environmentId: EnvironmentId; input: ConversationSummaryListInput }[],
  updateSettings: rs.fn(),
}));
rs.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        configValueAtom: () => state.config,
        updateSettings: { label: "updateSettings" },
      },
    }) as never,
);
rs.mock(import("../../state/session"), () => ({ useEnvironmentScope: () => true }) as never);
rs.mock(import("../../state/entities"), () => ({ useProject: () => null }) as never);
rs.mock(
  import("../../state/conversationSummaries"),
  () =>
    ({
      conversationSummaries: {
        list: (request: { environmentId: EnvironmentId; input: ConversationSummaryListInput }) => {
          state.lists.push(request);
          return state.list;
        },
        expand: () => state.expand,
      },
    }) as never,
);
rs.mock(
  import("../../state/use-atom-command"),
  () => ({ useAtomCommand: () => state.updateSettings }) as never,
);

import { ConversationSummariesDialog } from "./ConversationSummariesDialog";

const scope = {
  environmentId: EnvironmentId.make("summaries-browser"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread"),
};
const ref = (id: string) => ({
  kind: "message" as const,
  threadId: scope.threadId,
  messageId: MessageId.make(id),
  digest: "a".repeat(64),
});
const firstSource = { ...ref("first"), range: { start: 0, end: 33, total: 66 } };
const toolSource = {
  kind: "turn_item" as const,
  threadId: scope.threadId,
  itemId: TurnItemId.make("release-tool"),
  digest: "a".repeat(64),
};
const summary: ConversationSummary = {
  id: `summary:${"b".repeat(64)}`,
  projectId: scope.projectId,
  threadId: scope.threadId,
  sources: [firstSource, ref("second"), toolSource],
  statements: [
    {
      text: "The user wants releases signed.",
      citations: [firstSource, ref("second"), toolSource].map(conversationSummarySourceKey),
    },
  ],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  createdAt: "2026-10-22T00:00:00.000Z",
};

const configFor = (searchSupported: boolean) => ({
  environment: {
    capabilities: {
      conversationSummaries: true,
      projectSettingsOverrides: true,
      ...(searchSupported ? { conversationSummarySourceFormat: 2 as const } : {}),
    },
  },
  settings: DEFAULT_SERVER_SETTINGS,
});

function setup() {
  const registry = AtomRegistry.make();
  state.lists = [];
  const config = Atom.make(configFor(true));
  state.config = config;
  const list: ConversationSummaryList = {
    enabled: false,
    lastPass: {
      runId: RunId.make("run"),
      result: "failed",
      reason: "No model",
      generated: 0,
      waitingMessages: 3,
      at: summary.createdAt,
    },
    summaries: [
      { state: "available", summary },
      {
        state: "stale",
        id: `summary:${"c".repeat(64)}`,
        sourceCount: 12,
        createdAt: summary.createdAt,
        reason: "changed",
      },
    ],
    nextCursor: `summary:${"c".repeat(64)}`,
  };
  state.list = Atom.make(AsyncResult.success(list));
  const expansion: ConversationSummaryExpansion = {
    summary: {
      state: "stale",
      id: summary.id,
      sourceCount: summary.sources.length,
      createdAt: summary.createdAt,
      reason: "deleted",
    },
    sources: [
      {
        ref: firstSource,
        result: {
          state: "available",
          source: firstSource,
          text: "Please sign every release bundle.",
          title: "Thread",
          role: "user",
          createdAt: summary.createdAt,
          archived: false,
        },
      },
      { ref: ref("second"), result: { state: "unavailable", reason: "deleted" } },
      {
        ref: toolSource,
        result: {
          state: "available",
          source: toolSource,
          text: "Release signature verified.",
          title: "Verification",
          role: "tool",
          createdAt: summary.createdAt,
          archived: false,
        },
      },
    ],
    nextOffset: null,
  };
  state.expand = Atom.make(AsyncResult.success(expansion));
  state.updateSettings.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  return { registry, config };
}

it("shows current summaries with their sources, hides outdated text, and opts the project in", async () => {
  const { registry, config } = setup();
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <ConversationSummariesDialog {...scope} open onOpenChange={rs.fn()} />
    </RegistryContext.Provider>,
  );

  await expect.element(page.getByText(/The user wants releases signed\./)).toBeVisible();
  await expect.element(page.getByText("[#1, #2, #3]")).toBeVisible();
  await expect
    .element(page.getByText("Last pass failed. No model 3 older sources wait for a summary."))
    .toBeVisible();
  await expect.element(page.getByText(/Outdated: Source changed\./)).toBeVisible();

  await page.getByRole("button", { name: "Show sources" }).first().click();
  await expect.element(page.getByText("Please sign every release bundle.")).toBeVisible();
  await expect.element(page.getByText("Source deleted.", { exact: true })).toBeVisible();
  await expect.element(page.getByText("#3 · Tool")).toBeVisible();
  await expect.element(page.getByText("Release signature verified.")).toBeVisible();
  await expect.element(page.getByText(/The user wants releases signed\./)).not.toBeAttached();
  await page.getByRole("button", { name: "Hide sources" }).click();
  await expect.element(page.getByText(/The user wants releases signed\./)).not.toBeAttached();

  await page.getByRole("switch", { name: "Summarize older messages" }).click();
  expect(state.updateSettings).toHaveBeenCalledWith({
    environmentId: scope.environmentId,
    input: {
      patch: {
        projectSettingsOverrides: { [scope.projectId]: { enableConversationSummaries: true } },
        projectSettingsOverrideKeys: { [scope.projectId]: ["enableConversationSummaries"] },
      },
    },
  });

  await page.getByRole("button", { name: "Later", exact: true }).click();
  expect(state.lists.at(-1)?.input.cursor).toBe(`summary:${"c".repeat(64)}`);
  await page.getByRole("textbox", { name: "Search summaries" }).fill("signed");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  expect(state.lists.at(-1)?.input).toEqual({
    projectId: scope.projectId,
    threadId: scope.threadId,
    limit: 20,
    query: "signed",
  });
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  expect(state.lists.at(-1)?.input.query).toBeUndefined();
  await page.getByRole("textbox", { name: "Search summaries" }).fill("bundle");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  registry.set(config, configFor(false));
  await expect.element(page.getByText("Update this server to search summaries.")).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Search summaries" })).not.toBeAttached();
  expect(state.lists.at(-1)?.input.query).toBeUndefined();
  expect(state.lists.at(-1)?.input.cursor).toBeUndefined();
});
