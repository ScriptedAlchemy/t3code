import {
  BrowserCredentialBinding,
  BrowserCredentialError,
  BrowserCredentialFillInput,
  BrowserCredentialPrepareInput,
  BrowserCredentialReceipt,
} from "@t3tools/contracts/browserCredential";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PreviewTabId } from "@t3tools/contracts/preview";
import {
  BrowserNavigationTarget,
  PreviewAutomationActInput,
  PreviewAutomationDialogInput,
  PreviewAutomationError,
  PreviewAutomationEvaluateInput,
  PreviewAutomationNavigateInput,
  PreviewAutomationOpenInput,
  PreviewAutomationRecordingArtifact,
  PreviewAutomationRecordingStatus,
  PreviewAutomationResizeInput,
  PreviewAutomationResizeResult,
  PreviewAutomationSelectResult,
  PreviewAutomationSetColorSchemeInput,
  PreviewAutomationSetColorSchemeResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotMetadata,
  PreviewAutomationSnapshotPixels,
  PreviewAutomationStatus,
  PreviewAutomationTabTargetInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import * as Schema from "effect/Schema";
import * as FileSystem from "effect/FileSystem";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];

const PreviewToolFailure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const presentationFields = {
  toolIcon: Schema.optional(ToolActivityIcon),
  activityTargets: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literal("preview"),
        tabId: PreviewTabId.check(Schema.isMaxLength(256)),
      }),
    ).check(Schema.isMaxLength(16)),
  ),
};

const PreviewStatusResult = Schema.Struct({
  ...PreviewAutomationStatus.fields,
  ...presentationFields,
});

const PreviewActionResult = Schema.Struct(presentationFields);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const safeBrowserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

const readonlyBrowserTool = <T extends Tool.Any>(tool: T): T =>
  safeBrowserTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Idempotent, true) as T;

const PreviewStatusTool = Tool.make("preview_status", {
  description:
    "Report tab state: owner, dialog, URL, title, loading and viewport. No tab (`tabId:null`): try `preview_open`. `tabs`: thread tabs; `profiles`: logins. Read any tab; act on yours or unclaimed tabs without human control.",
  parameters: PreviewAutomationTabTargetInput,
  success: PreviewStatusResult,
  failure: PreviewToolFailure,
  dependencies,
})
  .annotate(Tool.Title, "Get preview status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// `url` already covers websites, so open only adds the dev-server target.
const EnvironmentPortTarget = BrowserNavigationTarget.members[1];

const PreviewOpenTool = browserTool(
  Tool.make("preview_open", {
    description:
      "Open and show a preview tab (open=false: background). For dev servers use target, not url. Reuse current tab unless tabId or reuseExistingTab=false. Parallel subagents must use reuseExistingTab=false and their own returned tabId.",
    parameters: PreviewAutomationOpenInput.mapFields(
      (fields) => ({ ...fields, target: Schema.optional(EnvironmentPortTarget) }),
      { unsafePreserveChecks: true },
    ),
    success: PreviewStatusResult,
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Open browser preview")
    .annotate(Tool.Destructive, false),
);

const PreviewDialogTool = browserTool(
  Tool.make("preview_dialog", {
    description:
      "Answer `preview_status` dialogs. HTTP sign-in is user-only. Dismiss it with its `authChallengeId`.",
    parameters: PreviewAutomationDialogInput,
    success: PreviewStatusResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Resolve browser dialog"),
);

const PreviewNavigateTool = safeBrowserTool(
  Tool.make("preview_navigate", {
    description:
      "Navigate the chosen tab. Pass `url` for a website, or `target:{kind:'environment-port',port}` for a dev server. Exactly one of `url` and `target`.",
    parameters: PreviewAutomationNavigateInput,
    success: PreviewStatusResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Navigate browser preview"),
);

const PreviewResizeTool = safeBrowserTool(
  Tool.make("preview_resize", {
    description:
      "Resize the chosen tab: {mode:'fill'}, {mode:'freeform',width,height}, or {mode:'preset',preset,orientation}. Changes CSS size only, not the user agent.",
    parameters: PreviewAutomationResizeInput,
    success: Schema.Struct({ ...PreviewAutomationResizeResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Resize browser viewport")
    .annotate(Tool.Idempotent, true),
);

const PreviewSetAppearanceTool = safeBrowserTool(
  Tool.make("preview_set_appearance", {
    description:
      "Set `prefers-color-scheme` for the chosen tab: 'dark', 'light', or 'system' to clear the override.",
    parameters: PreviewAutomationSetColorSchemeInput,
    success: Schema.Struct({
      ...PreviewAutomationSetColorSchemeResult.fields,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  })
    .annotate(Tool.Title, "Set preview appearance")
    .annotate(Tool.Idempotent, true),
);

// Not read-only: save=true writes the screenshot to disk.
export const PreviewSnapshotTool = safeBrowserTool(
  Tool.make("preview_snapshot", {
    description:
      "Only for browser work requested now, not unsolicited edit verification or a repeat of an earlier turn. Works on user-driven tabs. Returns state, elements, diagnostics and screenshot size. Target accessibilityTree refs with locator=aria-ref=<ref>, including frames; refs expire on navigation, snapshot or handoff. Text cap ~20 KB; preview_evaluate reads more on own/unclaimed tabs. Requested image: save=true, embed ![alt](screenshotPath).",
    parameters: Schema.Struct({
      ...PreviewAutomationTabTargetInput.fields,
      includeImage: Schema.optional(
        Schema.Boolean.annotate({
          description: "Default false. True only to see the page.",
        }),
      ),
      save: Schema.optional(
        Schema.Boolean.annotate({
          description: "Write PNG, return `screenshotPath`.",
        }),
      ),
    }),
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationSnapshot.fields, ...presentationFields }),
      Schema.Struct({ ...PreviewAutomationSnapshotMetadata.fields, ...presentationFields }),
      Schema.Struct({ ...PreviewAutomationSnapshotPixels.fields, ...presentationFields }),
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Inspect browser page"),
);

const PreviewActTool = browserTool(
  Tool.make("preview_act", {
    description:
      "Act on the tab using locator=aria-ref=<ref> from preview_snapshot, or x and y together. timeoutMs: 15000. click: button, clickCount 1-3. type: literal text, clear=true replaces. hover: menus/tooltips. select: values/labels in one native <select>; click custom menus and options. drag: source onto target. upload: absolute paths for a preview_status picker ([] cancels), or locator for a file input. press: key and modifiers on focus; click first to focus. scroll: page or locator container, positive deltaY down/deltaX right.",
    parameters: PreviewAutomationActInput,
    success: Schema.Union([
      Schema.Struct({ ...PreviewAutomationSelectResult.fields, ...presentationFields }),
      PreviewActionResult,
    ]),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Act in preview page"),
);

/** Wrap non-objects: MCP requires object structuredContent, and Claude Code rejects invalid results entirely. */
export const PreviewEvaluateResult = Schema.Struct({
  ...presentationFields,
  value: Schema.Unknown.annotate({
    description: "The JSON-serializable value the expression produced, or null.",
  }),
});

const PreviewEvaluateTool = browserTool(
  Tool.make("preview_evaluate", {
    description:
      "Run JavaScript in the page. It can change page state. Returns `{value}`, up to 64 KB. Needs your tab, or an unclaimed one. To read a tab the user drives, use `preview_snapshot`. Page tools write only on user request. Show results with `html_render`, never page tools.",
    parameters: PreviewAutomationEvaluateInput,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Evaluate JavaScript in preview"),
);

const PreviewWaitForTool = readonlyBrowserTool(
  Tool.make("preview_wait_for", {
    description:
      "Wait until all given locator, selector, text, and URL conditions match in the chosen tab.",
    parameters: PreviewAutomationWaitForInput,
    success: PreviewActionResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Wait for preview page condition"),
);

const PreviewRecordingStartTool = safeBrowserTool(
  Tool.make("preview_recording_start", {
    description: "Start recording the chosen tab.",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({
      ...PreviewAutomationRecordingStatus.fields,
      maxSizeBytes: Schema.Int,
      ...presentationFields,
    }),
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Start browser recording"),
);

const PreviewRecordingStopTool = safeBrowserTool(
  Tool.make("preview_recording_stop", {
    description:
      "Stop recording the chosen tab. Returns a local path to the recording file (max 50 MiB).",
    parameters: PreviewAutomationTabTargetInput,
    success: Schema.Struct({ ...PreviewAutomationRecordingArtifact.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, FileSystem.FileSystem, ServerConfig.ServerConfig],
  }).annotate(Tool.Title, "Stop browser recording"),
);

const PreviewPrepareCredentialTool = safeBrowserTool(
  Tool.make("preview_prepare_credential", {
    description:
      "Capture an exact input in your browser tab. Pass useId to request_secret as browserUseId, then its secretRef to preview_fill_credential. Unsupported browsers refuse capture.",
    parameters: BrowserCredentialPrepareInput,
    success: BrowserCredentialBinding,
    failure: Schema.Union([PreviewToolFailure, BrowserCredentialError]),
    dependencies,
  }).annotate(Tool.Title, "Capture browser credential destination"),
);

const PreviewFillCredentialTool = browserTool(
  Tool.make("preview_fill_credential", {
    description:
      "Fill the captured field once using its approved secretRef. Never submits. A repeated call returns its receipt without another fill; uncertain means inspect the page without retrying the secret.",
    parameters: BrowserCredentialFillInput,
    success: BrowserCredentialReceipt,
    failure: Schema.Union([PreviewToolFailure, BrowserCredentialError]),
    dependencies,
  }).annotate(Tool.Title, "Fill approved browser credential"),
);

export const PreviewToolkit = Toolkit.make(
  PreviewPrepareCredentialTool,
  PreviewFillCredentialTool,
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewSnapshotTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewStandardToolkit = Toolkit.make(
  PreviewPrepareCredentialTool,
  PreviewFillCredentialTool,
  PreviewDialogTool,
  PreviewStatusTool,
  PreviewOpenTool,
  PreviewNavigateTool,
  PreviewResizeTool,
  PreviewSetAppearanceTool,
  PreviewActTool,
  PreviewEvaluateTool,
  PreviewWaitForTool,
  PreviewRecordingStartTool,
  PreviewRecordingStopTool,
);

export const PreviewSnapshotToolkit = Toolkit.make(PreviewSnapshotTool);
