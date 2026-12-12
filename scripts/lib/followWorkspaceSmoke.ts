import * as NodeAssert from "node:assert/strict";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { Page } from "playwright-core";

import { acquireSmokeClient } from "./packagedSmokeClient.ts";

class FollowWorkspaceSmokeError extends Schema.TaggedError<FollowWorkspaceSmokeError>()(
  "FollowWorkspaceSmokeError",
  { stage: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    const detail = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `${this.stage}: ${detail}`;
  }
}

const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface FollowSmokeOptions {
  readonly page: Page;
  readonly t3Home: string;
  readonly artifactsDir: string;
  readonly onStep: (step: string) => void;
}

const checkFollowWorkspace = Effect.fn("FollowWorkspaceSmoke.check")(function* (
  options: FollowSmokeOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = yield* acquireSmokeClient(options.t3Home);
  const config = yield* client[WS_METHODS.serverGetConfig]({});
  const environmentId = config.environment.environmentId;
  const projectId = ProjectId.make("packaged-follow-project");
  const threadId = ThreadId.make("packaged-follow-thread");
  const workspaceRoot = path.join(options.t3Home, "follow-workspace");
  yield* fs.makeDirectory(path.join(workspaceRoot, "src"), { recursive: true });
  yield* fs.writeFileString(
    path.join(workspaceRoot, "src/follow.ts"),
    "// Packaged Follow fixture\nexport const value = 'FOLLOW_FILE_BEFORE';\n",
  );
  yield* client[WS_METHODS.projectsMutate]({
    type: "project.create",
    commandId: CommandId.make("packaged-follow-create-project"),
    projectId,
    title: "Packaged Follow",
    workspaceRoot,
  });
  yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
    type: "thread.create",
    commandId: CommandId.make("packaged-follow-create-thread"),
    threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Follow agent work",
    titleRenamed: true,
    modelSelection: {
      instanceId: ProviderInstanceId.make("federation_fixture_work"),
      model: "saved-model",
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    policySelection: BUILTIN_CHAT_POLICY_BINDING,
  });
  const projection = () => client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({ threadId });
  type ProviderWorkType = OrchestrationV2ThreadProjection["turnItems"][number]["type"];
  const waitForProviderWork = (itemType: ProviderWorkType) => {
    const missingWork = (cause: string) =>
      new FollowWorkspaceSmokeError({
        stage: `await committed ${itemType} with all provider runs completed`,
        cause,
      });
    return client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({ threadId }).pipe(
      Stream.mapEffect((event) =>
        event.kind === "snapshot" ? Effect.succeed(event.projection) : projection(),
      ),
      Stream.filter(
        (value) =>
          value.turnItems.some((item) => item.type === itemType) &&
          value.runs.length > 0 &&
          value.runs.every((item) => item.status === "completed"),
      ),
      Stream.runHead,
      Effect.flatMap((result) =>
        Effect.fromOption(result, () => missingWork("The thread subscription ended.")),
      ),
      Effect.timeoutOrElse({
        duration: "60 seconds",
        orElse: () => Effect.fail(missingWork("The thread projection timed out.")),
      }),
    );
  };
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const evidence = yield* Effect.tryPromise({
    try: async () => {
      const { page } = options;
      const editor = page.getByTestId("composer-editor");
      const panel = page.getByTestId("federated-follow-panel");
      const resource = panel.getByTestId("follow-resource");
      const rightPanelToggle = page.getByRole("button", {
        name: "Toggle right panel",
        exact: true,
      });
      const commandAttachment = editor.getByRole("button", {
        name: /^File attachment, command-Context\.txt,/,
      });
      const screenshot = (name: string) =>
        page.screenshot({ path: path.join(options.artifactsDir, name) });
      const openFollow = async () => {
        if ((await rightPanelToggle.getAttribute("aria-pressed")) !== "true") {
          await rightPanelToggle.click();
        }
        await page.getByRole("button", { name: "Add panel surface", exact: true }).click();
        await page.getByRole("menuitem", { name: "Follow", exact: true }).click();
        await panel.describe("Follow pane after selecting Follow from the add menu").waitFor();
      };
      const send = async (stage: "file" | "diff" | "command", type: ProviderWorkType) => {
        await editor.fill(`[fixture:follow:${stage}]`);
        await page.getByRole("button", { name: "Submit message", exact: true }).click();
        return run(waitForProviderWork(type));
      };

      options.onStep("opening the emitted Follow pane in the packaged client");
      await page.goto(`t3code://app/#/${environmentId}/${threadId}`);
      await editor.describe("composer for the seeded Follow thread").waitFor();
      await openFollow();
      await panel
        .getByTestId("follow-empty")
        .describe("Follow waiting for agent activity")
        .waitFor();
      await screenshot("follow-before.png");

      options.onStep("following a real provider file event and pausing on inspection");
      await send("file", "file_search");
      await resource
        .getByText("FOLLOW_FILE_BEFORE", { exact: false })
        .first()
        .describe("file contents from the provider's file search")
        .waitFor();
      await screenshot("follow-file.png");
      await resource.hover();
      await page.mouse.wheel(0, 240);
      await page
        .locator('[data-testid="federated-follow-panel"][data-follow-mode="paused"]')
        .describe("Follow paused after scrolling the file preview")
        .waitFor();

      options.onStep("keeping inspected content while the provider records a new diff");
      await send("diff", "file_change");
      await panel
        .getByTestId("follow-new-activity")
        .describe("new activity indicator after a diff arrives while paused")
        .waitFor();
      await resource
        .getByText("FOLLOW_FILE_BEFORE", { exact: false })
        .first()
        .describe("original file contents retained while Follow is paused")
        .waitFor();
      NodeAssert.equal(
        await resource.getByText("FOLLOW_DIFF_AFTER", { exact: false }).count(),
        0,
        "The new diff must stay out of the paused file preview.",
      );
      await screenshot("follow-paused.png");
      await panel.getByTestId("follow-toggle").click();
      await resource
        .getByText("FOLLOW_DIFF_AFTER", { exact: false })
        .first()
        .describe("hydrated diff contents after resuming Follow")
        .waitFor();
      await screenshot("follow-diff.png");

      options.onStep("pinning a hydrated diff while the next provider command completes");
      await panel.getByTestId("follow-pin").click();
      await page
        .locator('[data-testid="federated-follow-panel"][data-follow-mode="pinned"]')
        .describe("Follow in pinned mode after pinning the diff")
        .waitFor();
      const completed = await send("command", "command_execution");
      await panel
        .getByTestId("follow-new-activity")
        .describe("new activity indicator after a command finishes while pinned")
        .waitFor();
      await resource
        .getByText("FOLLOW_DIFF_AFTER", { exact: false })
        .first()
        .describe("diff contents retained while the completed command is available")
        .waitFor();
      await screenshot("follow-pinned.png");
      await panel.getByTestId("follow-toggle").click();
      await resource
        .getByText("FOLLOW_COMMAND_OUTPUT", { exact: false })
        .first()
        .describe("latest command output after resuming from the pinned diff")
        .waitFor();
      await panel.getByTestId("follow-pin").click();

      options.onStep("attaching the inspected command to an existing draft without sending");
      const draft = "Explain the command result before changing anything.";
      await editor.fill(draft);
      await panel.getByTestId("follow-attach").click();
      await panel
        .getByTestId("follow-attachment-status")
        .getByText("Attached to draft")
        .describe("confirmation that Follow attached the command context to the draft")
        .waitFor();
      await commandAttachment.describe("command context attachment in the composer").waitFor();
      NodeAssert.ok(
        (await editor.innerText()).includes(draft),
        "Attaching the command context must preserve the typed draft.",
      );
      const attached = await run(projection());
      NodeAssert.equal(
        attached.messages.filter((item) => item.role === "user").length,
        3,
        "Attaching the command context must not commit another user message.",
      );
      NodeAssert.equal(
        attached.runs.length,
        completed.runs.length,
        "Attaching the command context must not start another provider run.",
      );
      await screenshot("follow-attached.png");
      await commandAttachment.click();
      const preview = page
        .getByRole("dialog", { name: "command-Context.txt", exact: true })
        .describe("preview dialog for the command context attachment");
      await preview.waitFor();
      await preview
        .getByText("FOLLOW_COMMAND_OUTPUT", { exact: true })
        .first()
        .describe("recorded command output written into the attachment")
        .waitFor();
      await preview
        .getByText(`${environmentId} / ${threadId}`, { exact: true })
        .first()
        .describe("source environment and thread written into the attachment")
        .waitFor();
      await screenshot("follow-attachment-content.png");
      await preview.getByRole("button", { name: "Close", exact: true }).click();
      await preview.describe("command context preview after dismissing it").waitFor({
        state: "hidden",
      });

      options.onStep("closing and reopening Follow while retaining the composer draft");
      await page.getByRole("button", { name: "Close Follow", exact: true }).click();
      await panel.describe("Follow pane after closing its tab").waitFor({ state: "detached" });
      await page
        .getByRole("button", { name: "Toggle right panel", exact: true, pressed: false })
        .describe("collapsed right panel after closing its last tab")
        .waitFor();
      await openFollow();
      await resource
        .getByText("FOLLOW_COMMAND_OUTPUT", { exact: false })
        .first()
        .describe("latest recorded command output after reopening Follow")
        .waitFor();
      NodeAssert.equal(
        await panel.getAttribute("data-follow-mode"),
        "following",
        "Reopening Follow must resume following.",
      );
      NodeAssert.ok(
        (await editor.innerText()).includes(draft),
        "Closing and reopening Follow must preserve the typed draft.",
      );
      await commandAttachment
        .describe("draft attachment retained after reopening Follow")
        .waitFor();
      await screenshot("follow-reopened.png");
      return {
        environmentId,
        projectId,
        threadId,
        providerInstance: "federation_fixture_work",
        source: "packaged-federated-provider",
        readOnlyFileRendered: true,
        inspectionPausedFollowing: true,
        pausedContentRetained: true,
        omittedDiffHydrated: true,
        pinnedContentRetained: true,
        resumeSelectedLatest: true,
        attachmentAddedToDraft: true,
        attachmentContentAndSourceVerified: true,
        attachmentDidNotSendOrSteer: true,
        draftSurvivedCloseAndReopen: true,
        committedUserMessages: attached.messages.filter((item) => item.role === "user").length,
        providerWork: attached.turnItems
          .filter((item) => ["file_search", "file_change", "command_execution"].includes(item.type))
          .map((item) => ({ id: item.id, type: item.type, status: item.status })),
      };
    },
    catch: (cause) =>
      new FollowWorkspaceSmokeError({ stage: "packaged Follow interaction", cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.gen(function* () {
        const latest = yield* projection().pipe(Effect.timeout("5 seconds"));
        yield* fs.writeFileString(
          path.join(options.artifactsDir, "follow-failure.json"),
          yield* encodeEvidence({
            stage: error.stage,
            cause: String(error.cause),
            threadId,
            runs: latest.runs.map(({ id, status }) => ({ id, status })),
            turnItems: latest.turnItems,
          }),
        );
      }).pipe(Effect.ignoreCause),
    ),
  );
  yield* fs.writeFileString(
    path.join(options.artifactsDir, "follow-workspace.json"),
    yield* encodeEvidence(evidence),
  );
});

export const runFollowWorkspaceSmoke = (options: FollowSmokeOptions) =>
  Effect.runPromise(
    checkFollowWorkspace(options).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
