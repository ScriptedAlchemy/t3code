import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextRecord,
  PluginContextPrepared,
  PluginContextRecord,
} from "@t3tools/contracts/composerContext";
import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts/preview";
import { ServerProviderSkill } from "@t3tools/contracts/server";
import { PluginSettingField } from "@t3tools/contracts/pluginScreens";
import { ExtensionSettingValue } from "@t3tools/contracts/settings";
import type { PluginSurfaceKind } from "@t3tools/plugin-api/surface-parity";
import * as Schema from "effect/Schema";

import {
  FeatureBridgeContext,
  FeatureCollectionWatchParams,
  FeatureCommandParams,
  FeatureInvokeParams,
  FeatureWatchParams,
  RuntimeId as Id,
} from "./featureBridge.ts";
import { HOST_DRAFT_ATTACHMENTS_MAX, isHostThumbnail } from "./hostThumbnails.ts";
import {
  PluginResultKey,
  ScreenViewAsker,
  ScreenViewMount,
  ScreenViewState,
} from "./screenViewProtocol.ts";
import {
  ActivitySnapshotSchema,
  WorkspaceImagePart,
  WorkspaceObservationContext,
  WorkspacePanelMount,
  WorkspaceResourceSchema,
  WorkspaceSourceLocationSchema,
} from "./workspacePanelProtocol.ts";

export { ScreenViewMount, ScreenViewState } from "./screenViewProtocol.ts";
export {
  WORKSPACE_IMAGE_PART_BYTES,
  WorkspaceOpenResult,
  WorkspacePanelMount,
  WorkspaceResourceText,
} from "./workspacePanelProtocol.ts";

/**
 * The embedded plugin runtime renders a plugin's browser remote in a page with no session. It
 * reaches the host only through these messages, and the host authorizes each one against the
 * mounted surface. There is no general RPC passthrough.
 */
const PLUGIN_RUNTIME_PATH = "/plugin-runtime.html";
const PLUGIN_RUNTIME_MESSAGE_LIMIT = 2 * 1024 * 1024;
/** Bounds one collection message well inside the message limit. */
export const SIDEBAR_COLLECTION_MAX_THREADS = 2000;
export const SIDEBAR_COLLECTION_MAX_TITLE = 256;

const Path = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096));
const Oid = Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)));

export const PluginRuntimeOperation = Schema.Struct({
  pluginId: Id,
  releaseId: Id,
  hostApiVersion: Id,
  localId: Id,
  version: Id,
  scope: Schema.Literals(["project", "thread"]),
  access: Schema.Literal("read"),
});
export type PluginRuntimeOperation = typeof PluginRuntimeOperation.Type;

const ChangedRange = Schema.Struct({
  side: Schema.Literals(["left", "right"]),
  startLine: Schema.Int,
  endLine: Schema.Int,
});

/**
 * The longest pull request description a code view is sent. A longer one is left out rather than
 * cut short, so a view never takes half a description for the whole.
 */
export const PULL_REQUEST_DESCRIPTION_MAX_LENGTH = 65_536;
export const PULL_REQUEST_TITLE_MAX_LENGTH = 1024;

/**
 * A code view's review data and what the session lets it call. The mount carries it, and the host
 * sends it again whenever it changes, so more files or a new grant never reload the page.
 */
export const PullRequestCodeViewData = Schema.Struct({
  props: Schema.Struct({
    environmentId: Id,
    url: Schema.String.check(Schema.isMaxLength(2048)),
    title: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(PULL_REQUEST_TITLE_MAX_LENGTH)),
    ),
    description: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(PULL_REQUEST_DESCRIPTION_MAX_LENGTH)),
    ),
    headOid: Oid,
    commitOid: Oid,
    baseOid: Schema.optionalKey(Oid),
    files: Schema.Array(
      Schema.Struct({
        path: Path,
        pathSide: Schema.optionalKey(Schema.Literals(["left", "right"])),
        changedRanges: Schema.optionalKey(Schema.Array(ChangedRange)),
        additions: Schema.Int,
        deletions: Schema.Int,
        unresolvedThreads: Schema.Int,
      }),
    ).check(Schema.isMaxLength(3000)),
    hasMoreFiles: Schema.Boolean,
    reviewThreadsTruncated: Schema.Boolean,
  }),
  featureContext: Schema.NullOr(
    Schema.Struct({
      /** A review linked to no thread names none, and then offers only project reads. */
      scope: Schema.Struct({ environmentId: Id, projectId: Id, threadId: Schema.NullOr(Id) }),
      operations: Schema.Array(PluginRuntimeOperation).check(Schema.isMaxLength(256)),
    }),
  ),
  canQueryProjectCode: Schema.Boolean,
  /**
   * Present when the host lets the view call its own plugin through the feature client: in the
   * review's project, and in its thread when it is linked to one. A command needs that thread.
   */
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type PullRequestCodeViewData = typeof PullRequestCodeViewData.Type;

export const PullRequestCodeViewMount = Schema.Struct({
  surface: Schema.Literal("pull-request.code-view"),
  /** `<pluginId>/<localId>` of the contribution to render. */
  contributionId: Id,
  ...PullRequestCodeViewData.fields,
});
export type PullRequestCodeViewMount = typeof PullRequestCodeViewMount.Type;

export const LinkedItemsViewData = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Id,
      title: Schema.String.check(Schema.isMaxLength(1024)),
      kind: Schema.Literals(["thread", "pull-request", "issue"]),
      url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
      displayKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
      repository: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
      state: Schema.optionalKey(Schema.Literals(["draft", "open", "merged", "closed"])),
    }),
  ).check(Schema.isMaxLength(1000)),
});

/** What the `thread.details` view receives: the thread's project and working directory. */
export const ThreadDetailsViewData = Schema.Struct({
  projectName: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  workingDirectory: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))),
});
export type ThreadDetailsViewData = typeof ThreadDetailsViewData.Type;

/** Each admitted plugin's saved view choices, by plugin id: its own keys and JSON values. */
export const ViewPreferenceSnapshotSchema = Schema.Record(
  Id,
  Schema.Record(Schema.String.check(Schema.isMaxLength(128)), Schema.Unknown),
);

const hostViewMount = <V extends string, D extends Schema.Top>(view: V, data: D) =>
  Schema.Struct({
    surface: Schema.Literal("view"),
    view: Schema.Literal(view),
    scope: Schema.Struct({
      environmentId: Id,
      projectId: Schema.NullOr(Id),
      threadId: Schema.NullOr(Id),
    }),
    data,
    /** Releases the host admits for this scope; the page renders no other plugin's view. */
    admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
      Schema.isMaxLength(64),
    ),
    /** Present when the host lets the views read their plugins' operations in this scope. */
    feature: Schema.optionalKey(FeatureBridgeContext),
    /** Each admitted plugin's saved view choices, when the host keeps them. */
    preferences: Schema.optionalKey(ViewPreferenceSnapshotSchema),
  });

/** A host view and the plugin views around it. The host draws the built-in view natively. */
export const ViewMount = Schema.Union([
  hostViewMount("thread.linked-items", LinkedItemsViewData),
  hostViewMount("thread.details", ThreadDetailsViewData),
]);
export type ViewMount = typeof ViewMount.Type;
/** New data for a mounted host view, of the kind its mount carried. */
export const HostViewData = Schema.Union([LinkedItemsViewData, ThreadDetailsViewData]);
export type HostViewData = typeof HostViewData.Type;
export type LinkedItemsViewData = typeof LinkedItemsViewData.Type;

export const PluginSettingState = Schema.Struct({
  value: Schema.NullOr(ExtensionSettingValue),
  source: Schema.Literals(["project", "environment", "default"]),
});
export type PluginSettingState = typeof PluginSettingState.Type;

export const SettingsPageMount = Schema.Struct({
  surface: Schema.Literal("settings.page"),
  /** `<pluginId>/<localId>` of the page, which also keys its saved values. */
  contributionId: Id,
  scope: Schema.Struct({ environmentId: Id, projectId: Schema.NullOr(Id) }),
  fields: Schema.Array(PluginSettingField).check(Schema.isMaxLength(64)),
  /** Each declared field's value as the host resolved it when the page opened. */
  values: Schema.Record(Id, PluginSettingState),
  /** Whether this connection may change settings on the environment. */
  writable: Schema.Boolean,
  /** The page's own release, for reads in the page's environment or project. */
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type SettingsPageMount = typeof SettingsPageMount.Type;

/** Where a navigation page runs. A runtime page always belongs to one connected environment. */
export const NavigationPageScope = Schema.Struct({
  environmentId: Id,
  projectId: Schema.optionalKey(Id),
  threadId: Schema.optionalKey(Id),
});
export type NavigationPageScope = typeof NavigationPageScope.Type;

export const NavigationPageMount = Schema.Struct({
  surface: Schema.Literal("navigation.page"),
  /** `<pluginId>/<localId>` of the page to render. */
  contributionId: Id,
  scope: NavigationPageScope,
  resultKey: Schema.optionalKey(PluginResultKey),
  /** Present when the host lets the page read its own plugin's operations in this scope. */
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type NavigationPageMount = typeof NavigationPageMount.Type;

/**
 * The longest file, in UTF-8 bytes, whose actions a mobile client opens. A larger file is refused
 * whole rather than cut short: JSON may escape every character and the mount must fit one message.
 */
export const FILE_PREVIEW_ACTIONS_MAX_BYTES = 256 * 1024;

export const FilePreviewActionsViewData = Schema.Struct({
  path: Path,
  text: Schema.String.check(Schema.isMaxLength(FILE_PREVIEW_ACTIONS_MAX_BYTES)),
  initialLine: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  workspaceRevision: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
});
export type FilePreviewActionsViewData = typeof FilePreviewActionsViewData.Type;

/**
 * One plugin's view of a saved workspace file: its actions, or a contribution to the file preview.
 * Unlike a host view's strip, the user chose one contribution, so the page renders only that one,
 * from exactly the release it was listed from.
 */
export const FilePreviewActionsMount = Schema.Struct({
  surface: Schema.Literal("view"),
  view: Schema.Literals(["file.preview", "file.preview.actions"]),
  scope: Schema.Struct({ environmentId: Id, projectId: Id, threadId: Id }),
  data: FilePreviewActionsViewData,
  selection: Schema.Struct({ contributionId: Id, pluginId: Id, releaseId: Id }),
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type FilePreviewActionsMount = typeof FilePreviewActionsMount.Type;

export const FilePreviewViewData = Schema.Struct({
  path: Path,
  text: Schema.String.check(Schema.isMaxLength(FILE_PREVIEW_ACTIONS_MAX_BYTES)),
  initialLine: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type FilePreviewViewData = typeof FilePreviewViewData.Type;

/**
 * A saved workspace file the admitted plugins decorate or replace. The page draws web's source
 * viewer as the original, inside exactly the listed views, and is the preview's only scroller.
 * Contributions to the file preview are listed with the file's actions, never here.
 */
export const FilePreviewMount = Schema.Struct({
  surface: Schema.Literal("file.preview"),
  view: Schema.Literal("file.preview"),
  scope: Schema.Struct({ environmentId: Id, projectId: Id, threadId: Id }),
  data: FilePreviewViewData,
  views: Schema.Array(Schema.Struct({ contributionId: Id, pluginId: Id, releaseId: Id })).check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(64),
  ),
  /** Whether the client quotes lines of this file into its composer, as its native viewer does. */
  canQuote: Schema.Boolean,
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type FilePreviewMount = typeof FilePreviewMount.Type;

const SectionAccount = Schema.Struct({
  instanceId: Id,
  name: Schema.String.check(Schema.isMaxLength(256)),
});

/**
 * A saved file's actions inside the plugin views that decorate or replace them, composed as web's
 * actions strip composes them. Web draws no built-in actions, so the views wrap nothing; the listed
 * contributions render inline, as they do there.
 */
export const FilePreviewActionsComposedMount = Schema.Struct({
  surface: Schema.Literal("file.preview.actions"),
  view: Schema.Literal("file.preview.actions"),
  scope: Schema.Struct({ environmentId: Id, projectId: Id, threadId: Id }),
  data: FilePreviewActionsViewData,
  views: Schema.Array(Schema.Struct({ contributionId: Id, pluginId: Id, releaseId: Id })).check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(64),
  ),
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type FilePreviewActionsComposedMount = typeof FilePreviewActionsComposedMount.Type;

/**
 * A section the client has no native control for, as data for web's own control on the page. The
 * client builds it from what its connection may read and sends it again whenever that changes. It
 * holds no credentials: anything the control does goes back to the client as a section action.
 */
export const SettingsSectionBody = Schema.Union([
  Schema.TaggedStruct("plugins-startup", {
    plugins: Schema.Array(
      Schema.Struct({
        pluginId: Id,
        releaseId: Id,
        title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
        available: Schema.Boolean,
        startup: Schema.NullOr(
          Schema.Struct({
            status: Schema.Literals(["starting", "waiting", "failed", "changed"]),
            canRetry: Schema.Boolean,
          }),
        ),
        /** Whether the catalog names a website; the client opens it, never a page-given address. */
        hasHomepage: Schema.Boolean,
      }),
    ).check(Schema.isMaxLength(500)),
    /** Whether this connection may start plugins again, as the client read it when it sent this. */
    canRetry: Schema.Boolean,
  }),
  /** The accounts that use a provider plugin, and those this connection may connect to it. */
  Schema.TaggedStruct("plugin-accounts", {
    addsProvider: Schema.Boolean,
    active: Schema.Boolean,
    canChange: Schema.Boolean,
    needsSetup: Schema.Boolean,
    restartRequired: Schema.Boolean,
    accounts: Schema.Array(SectionAccount).check(Schema.isMaxLength(200)),
    connectable: Schema.Array(SectionAccount).check(Schema.isMaxLength(200)),
  }),
  /** Where a running plugin shows up in this client outside Settings. Nothing in it acts. */
  Schema.TaggedStruct("plugin-places", {
    panels: Schema.Array(
      Schema.Struct({ id: Id, title: Schema.String.check(Schema.isMaxLength(256)) }),
    ).check(Schema.isMaxLength(64)),
    inComposer: Schema.Boolean,
  }),
]);
export type SettingsSectionBody = typeof SettingsSectionBody.Type;

/** What web's control on a section's page asks the client to do. The client checks again first. */
export const SettingsSectionAction = Schema.Union([
  Schema.TaggedStruct("retryPlugin", { pluginId: Id }),
  Schema.TaggedStruct("openPluginWebsite", { pluginId: Id }),
  /** Opens one account in the client's Providers, where any connecting is done natively. */
  Schema.TaggedStruct("openAccount", { instanceId: Id }),
  Schema.TaggedStruct("openProviders", {}),
]);
export type SettingsSectionAction = typeof SettingsSectionAction.Type;

/**
 * The plugin views of one settings section, bound to the environment or project the screen edits.
 * The host draws the section itself; the page reports where its decorators and replacement put it.
 */
export const SettingsSectionMount = Schema.Struct({
  surface: Schema.Literal("view"),
  view: Schema.Literal("settings.section"),
  scope: Schema.Struct({ environmentId: Id, projectId: Schema.NullOr(Id) }),
  data: Schema.Struct({ sectionId: Id }),
  /** Releases the host admits for this scope; the page renders no other plugin's view. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
  /** Renders contributions only, while mobile hosts no decorator or replacement of a section. */
  contributionsOnly: Schema.Boolean,
  /** The section's data, when the page draws it with web's control instead of the client. */
  body: Schema.optionalKey(SettingsSectionBody),
  feature: Schema.optionalKey(FeatureBridgeContext),
});
export type SettingsSectionMount = typeof SettingsSectionMount.Type;

const DraftText = Schema.String.check(Schema.isMaxLength(200_000));
const InteractionMode = Schema.Literals(["default", "plan"]);
const Label = Schema.String.check(Schema.isMaxLength(256));
const ModelChoice = Schema.Struct({ instanceId: Id, model: Id });

/** The thread under a command's composer, as web's composer thread snapshot shows it. */
export const PluginRuntimeComposerThread = Schema.Struct({
  /** Null when the thread's provider cannot compact on request. */
  compaction: Schema.NullOr(
    Schema.Struct({ disabledReason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))) }),
  ),
  canStartTurn: Schema.Boolean,
  /** The thread's active proposed plan while it is idle; the only plan a command may implement. */
  proposedPlan: Schema.NullOr(
    Schema.Struct({ id: Id, title: Schema.NullOr(Label), markdown: DraftText }),
  ),
});
export type PluginRuntimeComposerThread = typeof PluginRuntimeComposerThread.Type;

/** The host composer a command may edit, as it was when the command started. */
export const PluginRuntimeComposer = Schema.Struct({
  draftKey: Id,
  revision: Schema.Int,
  text: DraftText,
  attachmentCount: Schema.Int,
  canEdit: Schema.Boolean,
  canSubmit: Schema.Boolean,
  disabledReason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  isRunning: Schema.Boolean,
  interactionMode: InteractionMode,
  /** Whether this composer offers plan mode, so the page refuses a plan request at once. */
  planModeAvailable: Schema.Boolean,
  /** Null without an available provider. */
  modelSelection: Schema.NullOr(ModelChoice),
  /** The models a command may choose for this draft. */
  availableModels: Schema.Array(Schema.Struct({ ...ModelChoice.fields, label: Label })).check(
    Schema.isMaxLength(500),
  ),
});
export type PluginRuntimeComposer = typeof PluginRuntimeComposer.Type;

/** One run of a plugin command. The page runs it headless and reports its result. */
export const CommandMount = Schema.Struct({
  surface: Schema.Literal("command"),
  /** `<pluginId>/<localId>` of the command to run. */
  contributionId: Id,
  scope: Schema.Struct({
    environmentId: Id,
    projectId: Schema.NullOr(Id),
    threadId: Schema.NullOr(Id),
  }),
  /** Null when no composer is open for this scope; composer calls are then refused. */
  composer: Schema.NullOr(PluginRuntimeComposer),
  /** Null without a started thread; compaction and new turns are then refused. */
  thread: Schema.NullOr(PluginRuntimeComposerThread),
  /** Releases the host admits for this scope; the page runs no other plugin's command. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
});
export type CommandMount = typeof CommandMount.Type;

const Keys = Schema.Array(Id).check(Schema.isMaxLength(SIDEBAR_COLLECTION_MAX_THREADS));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The loaded threads a sidebar collection policy sees, tagged so a late answer can be dropped. */
export const SidebarCollectionRuntimeInput = Schema.Struct({
  /** The list this input belongs to. One page serves every list on its environment. */
  channel: Id,
  revision: Revision,
  threads: Schema.Array(
    Schema.Struct({
      key: Id,
      environmentId: Id,
      projectId: Id,
      threadId: Id,
      title: Schema.String.check(Schema.isMaxLength(SIDEBAR_COLLECTION_MAX_TITLE)),
      parentThreadId: Schema.NullOr(Id),
      policy: Schema.NullOr(Schema.Struct({ pluginId: Id, localId: Id })),
    }),
  ).check(Schema.isMaxLength(SIDEBAR_COLLECTION_MAX_THREADS)),
  protectedKeys: Schema.Array(Id).check(Schema.isMaxLength(16)),
  hasUnloadedSettledThreads: Schema.Boolean,
});
export type SidebarCollectionRuntimeInput = typeof SidebarCollectionRuntimeInput.Type;

/** What the admitted policies ask of the threads of one input revision. */
export const SidebarCollectionRuntimeResult = Schema.Struct({
  channel: Id,
  revision: Revision,
  filtersVisibility: Schema.Boolean,
  /** Whether an admitted policy declares `order`; only the first one orders rows. */
  ordersRows: Schema.Boolean,
  hiddenKeys: Keys,
  orderedKeys: Keys,
  failedPolicies: Schema.Array(Id).check(Schema.isMaxLength(64)),
});
export type SidebarCollectionRuntimeResult = typeof SidebarCollectionRuntimeResult.Type;

/**
 * Runs one environment's sidebar collection policies over that environment's loaded threads. The
 * page draws nothing; the host applies the answer to its own list.
 */
export const SidebarCollectionMount = Schema.Struct({
  surface: Schema.Literal("sidebar.collection"),
  environmentId: Id,
  /** Releases the host admits for this environment; the page runs no other plugin's policy. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
  input: SidebarCollectionRuntimeInput,
});
export type SidebarCollectionMount = typeof SidebarCollectionMount.Type;

/**
 * The admitted releases' `search.source` contributions, run in one project or thread. The host
 * sends each query; a newer query cancels the older one's reads, and the host drops its results.
 */
export const SearchMount = Schema.Struct({
  surface: Schema.Literal("search.source"),
  scope: Schema.Struct({ environmentId: Id, projectId: Id, threadId: Schema.optionalKey(Id) }),
  /** Releases this environment runs as served; the page queries no other plugin's source. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
  /** What the sources' reads go through; the host checks each one again. */
  feature: FeatureBridgeContext,
});
export type SearchMount = typeof SearchMount.Type;

/** One page of a source's results for one query. */
export const SearchResults = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** `<pluginId>/<localId>` of the source. */
  sourceId: Id,
  results: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
      title: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
      /** `<pluginId>/<localId>` of the navigation page the result opens. */
      pageId: Id,
      resultKey: Schema.optionalKey(PluginResultKey),
    }),
  ).check(Schema.isMaxLength(30)),
  emptyMessage: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  /** The source has answered this query in full. */
  done: Schema.Boolean,
});
export type SearchResults = typeof SearchResults.Type;

const BrowserRefusal = Schema.Literals([
  "inactive",
  "stale-target",
  "navigation-policy",
  "permission-denied",
  "not-controlling",
  "unavailable",
  "invalid-url",
]);

/** What a browser extension observes of its tab: plugin-api's `BrowserSnapshot` without the target. */
export const BrowserViewData = Schema.Struct({
  renderer: Schema.Literals(["native", "streamed", "unavailable"]),
  displayUrl: Schema.String.check(Schema.isMaxLength(PREVIEW_URL_MAX_LENGTH)),
  title: Schema.String.check(Schema.isMaxLength(1024)),
  loading: Schema.Boolean,
  control: Schema.Literals(["human", "agent", "other", "none"]),
  canNavigate: Schema.Boolean,
  canReload: Schema.Boolean,
  disabledReason: Schema.NullOr(BrowserRefusal),
});
export type BrowserViewData = typeof BrowserViewData.Type;

/**
 * The browser extensions of one thread browser tab: the toolbar, menu and panels of the releases
 * the host admits. `generation` is the host's lifetime of this tab binding; a new one remounts.
 */
export const BrowserMount = Schema.Struct({
  surface: Schema.Literal("browser"),
  scope: Schema.Struct({ environmentId: Id, projectId: Schema.NullOr(Id), threadId: Id }),
  target: Schema.Struct({ tabId: Id, generation: Id }),
  data: BrowserViewData,
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
});
export type BrowserMount = typeof BrowserMount.Type;

const DispatchMode = Schema.Literals(["auto", "queue", "steer", "restart"]);

/**
 * One check of a send against the admitted releases' composer intent hooks. The page runs them
 * headless, as web's composer does before a provider turn, and answers once.
 */
export const ComposerIntentMount = Schema.Struct({
  surface: Schema.Literal("composer.intent"),
  scope: Schema.Struct({
    environmentId: Id,
    projectId: Schema.NullOr(Id),
    threadId: Schema.NullOr(Id),
  }),
  composer: PluginRuntimeComposer,
  submissionTarget: Schema.Literals(["provider-turn", "pending-user-input"]),
  dispatchMode: Schema.optionalKey(DispatchMode),
  /** False for an edited queued message, which web validates without preparing again. */
  prepare: Schema.Boolean,
  /** Releases the host admits for this scope; the page runs no other plugin's hooks. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
});
export type ComposerIntentMount = typeof ComposerIntentMount.Type;

/**
 * What the host's own editor needs to draw the native draft on the page: the caret, the records
 * the draft's chips name, and the provider's skills. Scoped to this draft; plugins never see it.
 */
export const ComposerEditorState = Schema.Struct({
  selection: Schema.Struct({ start: Schema.Int, end: Schema.Int }),
  records: Schema.Array(ComposerContextRecord).check(
    Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
  ),
  skills: Schema.Array(ServerProviderSkill).check(Schema.isMaxLength(500)),
  /**
   * The draft's attachments as the native composer lists them, with a bounded thumbnail of each
   * image the host could draw. Never a path: the page reads only what is here.
   */
  attachments: Schema.Array(
    Schema.Struct({
      attachment: Schema.Struct({
        type: Schema.Literals(["image", "file"]),
        id: Id,
        name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(255)),
        mimeType: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100)),
        sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
      thumbnail: Schema.NullOr(
        Schema.String.check(Schema.makeFilter((value: string) => isHostThumbnail(value))),
      ),
    }),
  ).check(Schema.isMaxLength(HOST_DRAFT_ATTACHMENTS_MAX)),
  /** Whether the native composer's Stop would interrupt a run now. */
  canInterrupt: Schema.Boolean,
  /**
   * The admitted context codecs' actions the native composer offers now, by label. Running one
   * opens the native client's own pick; the page never sees a codec's choices or records.
   */
  contextActions: Schema.Array(
    Schema.Struct({
      codecId: Id,
      label: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
    }),
  ).check(Schema.isMaxLength(32)),
});
export type ComposerEditorState = typeof ComposerEditorState.Type;

/**
 * A composer part a plugin draws over the native composer: its toolbar, or its editor as the
 * active editor. The native composer keeps the draft and the send; the page edits that draft
 * through the composer methods and hears each change of it as `composerUpdate`.
 */
export const ComposerSurfaceMount = Schema.Struct({
  surface: Schema.Literal("composer.surface"),
  /** `composer`: the whole composer, which decorators, a replacement or a layout wrap. */
  part: Schema.Literals(["toolbar", "editor", "composer"]),
  scope: Schema.Struct({
    environmentId: Id,
    projectId: Schema.NullOr(Id),
    threadId: Schema.NullOr(Id),
  }),
  composer: PluginRuntimeComposer,
  thread: Schema.NullOr(PluginRuntimeComposerThread),
  /** For the editor part: what the host's own editor draws the draft with. */
  editor: Schema.NullOr(ComposerEditorState),
  /** Releases the host admits for this scope; the page draws no other plugin's part. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
});
export type ComposerSurfaceMount = typeof ComposerSurfaceMount.Type;

const ContextChoice = Schema.Struct({
  label: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(200)),
  reference: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)),
});
export type PluginContextChoice = typeof ContextChoice.Type;

/**
 * One use of the admitted releases' composer context codecs, answered once and headless, as web's
 * composer uses them: prepare a send's plugin records again, search one codec's action, or prepare
 * one picked choice. The native client keeps the draft and the send and builds every receipt; the
 * page only decodes and prepares, reading through the feature bridge.
 */
/**
 * One environment's draft versions, run by its selected composer.drafts plugin: the page keeps web's
 * draft-version engine with that plugin's history, and the host sends each step as `draftsTick`. The
 * native client keeps the drafts and the storage, and applies what the page answers only while
 * neither changed since it asked.
 */
export const ComposerDraftsMount = Schema.Struct({
  surface: Schema.Literal("composer.drafts"),
  environmentId: Id,
  /**
   * The releases with a composer.drafts history this environment serves. The page runs the one its
   * registry selects, as web does, and only if it is one of these; every answer names it.
   */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
});
export type ComposerDraftsMount = typeof ComposerDraftsMount.Type;

const DraftsOp = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["open", "sync", "edited"]) }),
  Schema.Struct({ kind: Schema.Literals(["showOther", "discard"]), key: Id, id: Id }),
  Schema.Struct({
    kind: Schema.Literal("erase"),
    keys: Schema.Array(Id).check(Schema.isMaxLength(1000)),
  }),
  /** A message entered or left the client's outbox; the history hears of it, the outbox sends. */
  Schema.Struct({ kind: Schema.Literals(["beginSend", "endSend"]), id: Id }),
  /**
   * A message the outbox already held when the app started: the history's own recovery runs for
   * it. Its answer is reported as `draftsSettle`; the outbox stays the only sender either way.
   */
  Schema.Struct({
    kind: Schema.Literal("recoverSend"),
    id: Id,
    timeout: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 600_000 })),
  }),
]);
export type DraftsOp = typeof DraftsOp.Type;

/** One step of a drafts mount: the drafts and stored versions as the host has them now. */
export const DraftsTick = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  op: DraftsOp,
  /** Each draft's content as a version would hold it; an empty composer is absent. */
  drafts: Schema.Record(Id, Schema.Unknown),
  entries: Schema.Record(Id, Schema.String),
  now: Schema.Number,
});
export type DraftsTick = typeof DraftsTick.Type;

/** What a step did: storage writes (null removes), versions to show (null empties) and offers. */
export const DraftsResult = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The release whose history decided this answer. */
  owner: Schema.Struct({ pluginId: Id, releaseId: Id }),
  writes: Schema.Record(Id, Schema.NullOr(Schema.String)),
  shown: Schema.Array(Schema.Struct({ key: Id, content: Schema.Unknown })).check(
    Schema.isMaxLength(1000),
  ),
  offered: Schema.Record(Id, Schema.Unknown),
});
export type DraftsResult = typeof DraftsResult.Type;

/** A rewind copy as a page sees it: the message, never its files, which the host keeps. */
const RewindCardCopy = Schema.Struct({
  commandId: Id,
  environmentId: Id,
  threadId: Id,
  message: Schema.Unknown,
});
/**
 * A question to the history about the host's rewind copies: which a thread shows as cards, or what
 * using or discarding one does. The page answers with the history's own `rewindCards` and
 * `rewindActions`; putting back and discarding are the host's, through `drafts.rewind*`.
 */
export const DraftsRewind = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  request: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("cards"),
      copies: Schema.Array(RewindCardCopy).check(Schema.isMaxLength(500)),
      inHand: Schema.Array(Id).check(Schema.isMaxLength(500)),
      thread: Schema.Struct({ environmentId: Id, threadId: Id }),
    }),
    Schema.Struct({
      kind: Schema.Literals(["use", "discard"]),
      copy: RewindCardCopy,
      /** What to say when discarding fails, in the user's language. */
      failed: Schema.String.check(Schema.isMaxLength(2000)),
    }),
  ]),
});
export type DraftsRewind = typeof DraftsRewind.Type;

/** The answer to one rewind question, by its `seq`, from the release that decided it. */
export const DraftsRewindResult = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  owner: Schema.Struct({ pluginId: Id, releaseId: Id }),
  /** For `cards`: the copies to show, each with whether it can be put back. */
  cards: Schema.NullOr(
    Schema.Array(Schema.Struct({ commandId: Id, usable: Schema.Boolean })).check(
      Schema.isMaxLength(500),
    ),
  ),
  /** For `use` and `discard`: the error to show, if any. */
  error: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000))),
});
export type DraftsRewindResult = typeof DraftsRewindResult.Type;

export const ComposerContextMount = Schema.Struct({
  surface: Schema.Literal("composer.context"),
  /** A codec reads a thread: web binds it only to a project's live thread. */
  scope: Schema.Struct({ environmentId: Id, projectId: Id, threadId: Id }),
  /** Releases the host admits for this scope; the page runs no other plugin's codec. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
  feature: FeatureBridgeContext,
  request: Schema.Union([
    /** The admitted codecs that offer an action, with the label each shows. */
    Schema.Struct({ kind: Schema.Literal("actions") }),
    Schema.Struct({
      kind: Schema.Literal("prepare"),
      records: Schema.Array(PluginContextRecord).check(Schema.isMaxLength(64)),
    }),
    /** `codecId` is `<pluginId>/<localId>`. */
    Schema.Struct({
      kind: Schema.Literal("search"),
      codecId: Id,
      query: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
    }),
    Schema.Struct({ kind: Schema.Literal("select"), codecId: Id, choice: ContextChoice }),
  ]),
});
export type ComposerContextMount = typeof ComposerContextMount.Type;

/** What the codecs answered. Anything that failed, threw or was refused is `unavailable`. */
export const ComposerContextAnswer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prepared"),
    /** One per record, in order. */
    prepared: Schema.Array(PluginContextPrepared).check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    kind: Schema.Literal("actions"),
    actions: Schema.Array(
      Schema.Struct({
        codecId: Id,
        label: Schema.String.check(
          Schema.isTrimmed(),
          Schema.isNonEmpty(),
          Schema.isMaxLength(200),
        ),
      }),
    ).check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    kind: Schema.Literal("choices"),
    choices: Schema.Array(ContextChoice).check(Schema.isMaxLength(10)),
  }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
]);
export type ComposerContextAnswer = typeof ComposerContextAnswer.Type;

/** Bounds one rows message: the rows on screen, never the whole list. */
export const PLUGIN_ROWS_MAX = 64;
export const PLUGIN_ROW_TEXT_MAX = 64 * 1024;

const RowCoordinate = Schema.Number.check(
  Schema.isBetween({ minimum: -100_000, maximum: 100_000 }),
);
const RowLength = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }));
const RowRect = Schema.Struct({
  x: RowCoordinate,
  y: RowCoordinate,
  width: RowLength,
  height: RowLength,
});

const MessageRowData = Schema.Struct({
  messageId: Id,
  role: Schema.Literals(["user", "assistant", "system"]),
  text: Schema.String.check(Schema.isMaxLength(PLUGIN_ROW_TEXT_MAX)),
  streaming: Schema.Boolean,
});
const SidebarThreadRowData = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(1024)),
  active: Schema.Boolean,
});

const RowView = Schema.Literals(["timeline.message", "timeline.actions", "sidebar.thread"]);

/**
 * The rows a host shows now and where it placed each one's plugin views, in the page's own
 * coordinates. Each row keeps its own scope, so one row's views never see another's thread.
 */
export const PluginRowsLayout = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rows: Schema.Array(
    Schema.Struct({
      id: Id,
      rect: RowRect,
      /** The host's own row height; the page leaves exactly this much room wherever it shows. */
      originalHeight: RowLength,
      /**
       * The view this row's slot belongs to, when one page serves several on a screen, as a
       * message and its actions do. The mount's view otherwise.
       */
      view: Schema.optionalKey(RowView),
      scope: Schema.Struct({ projectId: Schema.NullOr(Id), threadId: Schema.NullOr(Id) }),
      data: Schema.Union([MessageRowData, SidebarThreadRowData]),
    }),
  ).check(Schema.isMaxLength(PLUGIN_ROWS_MAX)),
});
export type PluginRowsLayout = typeof PluginRowsLayout.Type;

/**
 * One page for every visible row of a list on one screen, instead of one page per row. The host
 * draws its rows natively and takes touches back everywhere but the slots it placed.
 */
export const RowsMount = Schema.Struct({
  surface: Schema.Literal("rows"),
  view: RowView,
  environmentId: Id,
  /** Releases the host admits for this environment; the page renders no other plugin's view. */
  admitted: Schema.Array(Schema.Struct({ pluginId: Id, releaseId: Id })).check(
    Schema.isMaxLength(64),
  ),
  layout: PluginRowsLayout,
});
export type RowsMount = typeof RowsMount.Type;

/**
 * What each row's views now take: their whole height, whether they still show the host's row, and
 * where the room left for it starts, so decorators truly wrap the host's row.
 */
export const PluginRowSizes = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rows: Schema.Array(
    Schema.Struct({ id: Id, height: RowLength, original: Schema.Boolean, originalTop: RowLength }),
  ).check(Schema.isMaxLength(PLUGIN_ROWS_MAX)),
});
export type PluginRowSizes = typeof PluginRowSizes.Type;

export const PluginRuntimeMount = Schema.Union([
  PullRequestCodeViewMount,
  ViewMount,
  SettingsPageMount,
  NavigationPageMount,
  FilePreviewActionsMount,
  FilePreviewMount,
  FilePreviewActionsComposedMount,
  SettingsSectionMount,
  CommandMount,
  ComposerIntentMount,
  ComposerSurfaceMount,
  SidebarCollectionMount,
  SearchMount,
  BrowserMount,
  WorkspacePanelMount,
  ScreenViewMount,
  ComposerContextMount,
  ComposerDraftsMount,
  RowsMount,
]);
export type PluginRuntimeMount = typeof PluginRuntimeMount.Type;
export type PluginRuntimeSurface = PluginRuntimeMount["surface"];

/**
 * The parity kinds the runtime mounts on mobile. The parity table's `web-runtime` rows must match
 * it, every kind must reach a mount above, and each app's `PLUGIN_RUNTIME_PLACEMENTS` names every
 * place that mounts each kind.
 */
/**
 * `composer.editor` joins once both mobile clients' slash and mention menus, voice input and
 * context chips behave as on web with the page's editor active. Until then the native editor stays.
 */
export const PLUGIN_RUNTIME_HOSTED_KINDS = [
  "pull-request.code-view",
  "view.contribution:thread.linked-items",
  "view.decorator:thread.linked-items",
  "view.replacement:thread.linked-items",
  "view.contribution:thread.details",
  "view.decorator:thread.details",
  "view.replacement:thread.details",
  "settings.page",
  "navigation.page",
  "view.contribution:file.preview.actions",
  "view.decorator:file.preview.actions",
  "view.replacement:file.preview.actions",
  "view.contribution:file.preview",
  "view.decorator:file.preview",
  "view.replacement:file.preview",
  "view.contribution:settings.section",
  "view.decorator:settings.section",
  "view.replacement:settings.section",
  "command",
  "composer.intent.prepare",
  "composer.intent.validate",
  "composer.context.codec",
  "composer.drafts",
  "toolbar",
  "sidebar.collection",
  "search.source",
  "browser.toolbar",
  "browser.menu",
  "browser.panel",
  "workspace.panel",
  "screen.view",
] as const satisfies ReadonlyArray<PluginSurfaceKind>;
export type PluginRuntimeHostedKind = (typeof PLUGIN_RUNTIME_HOSTED_KINDS)[number];

/**
 * Every real place an app mounts each hosted kind: a route, or a named place beside the routes such
 * as a sidebar. A kind may have several. The first is the route that opens it.
 */
export type PluginRuntimePlacements<P extends string> = {
  readonly [K in PluginRuntimeHostedKind]: readonly [P, ...P[]];
};

type FirstPlacement<P> = P extends readonly [infer First, ...unknown[]] ? First : never;

/** The route that opens each hosted kind: its first placement. */
export function pluginRuntimeRoutes<const T extends PluginRuntimePlacements<string>>(
  placements: T,
): { readonly [K in keyof T]: FirstPlacement<T[K]> } {
  return Object.fromEntries(Object.entries(placements).map(([kind, [route]]) => [kind, route])) as {
    readonly [K in keyof T]: FirstPlacement<T[K]>;
  };
}

const Arrangement = Schema.Struct({
  hiddenIds: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(1000))),
  orderedIds: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(1000))),
  revision: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
});
export type PluginRuntimeArrangement = typeof Arrangement.Type;

const ExpectedRevision = { expectedRevision: Schema.optionalKey(Schema.Int) };

const Position = Schema.Struct({ side: Schema.Literals(["left", "right"]), line: Schema.Int });

/** Each method, the surfaces that may call it, and its parameters. */
export const PluginRuntimeMethods = {
  "pullRequest.readRevisionFile": {
    surfaces: ["pull-request.code-view"],
    params: Schema.Struct({ path: Path }),
  },
  "pullRequest.revealLocation": {
    surfaces: ["pull-request.code-view"],
    params: Schema.Struct({
      path: Path,
      position: Schema.optionalKey(Position),
      pathSide: Schema.optionalKey(Schema.Literals(["left", "right"])),
    }),
  },
  "projectCode.query": {
    surfaces: ["pull-request.code-view"],
    params: Schema.Struct({ input: Schema.Unknown }),
  },
  "feature.read": {
    surfaces: ["pull-request.code-view"],
    params: Schema.Struct({ operation: PluginRuntimeOperation, input: Schema.Unknown }),
  },
  /** On a search, only an admitted release's reads; on a page, only its own plugin's. */
  /** Whether the outbox no longer holds a message: it arrived, or the outbox settled it. */
  "drafts.askDelivery": {
    surfaces: ["composer.drafts"],
    params: Schema.Struct({ id: Id }),
  },
  /** Puts back a rewind copy of the mount's environment; answers the error to show, or null. */
  "drafts.rewindPutBack": {
    surfaces: ["composer.drafts"],
    /** The copy by command and thread; the mount's environment is the only one it may name. */
    params: Schema.Struct({ commandId: Id, threadId: Id }),
  },
  /** Removes a rewind copy of the mount's environment; fails when it could not. */
  "drafts.rewindDiscard": {
    surfaces: ["composer.drafts"],
    params: Schema.Struct({ commandId: Id, threadId: Id }),
  },
  "feature.invoke": {
    surfaces: [
      "view",
      "settings.page",
      "search.source",
      "navigation.page",
      "file.preview",
      "file.preview.actions",
      "workspace.panel",
      "screen.view",
      "composer.context",
      "pull-request.code-view",
    ],
    params: FeatureInvokeParams,
  },
  /** A plugin domain command, only with the operate grant the host gave the mount. */
  "feature.command": {
    surfaces: [
      "view",
      "settings.page",
      "navigation.page",
      "workspace.panel",
      "screen.view",
      "pull-request.code-view",
    ],
    params: FeatureCommandParams,
  },
  /** A live domain subscription. Frames arrive as `feed`; the response ends the watch. */
  "feature.watch": {
    surfaces: ["view", "settings.page", "navigation.page", "workspace.panel", "screen.view"],
    params: FeatureWatchParams,
  },
  /** A declared project collection. Frames arrive as `feed`; the response ends the watch. */
  "feature.watchProjectCollection": {
    surfaces: ["view", "settings.page", "navigation.page", "workspace.panel", "screen.view"],
    params: FeatureCollectionWatchParams,
  },
  /** A section drawn on the page asks the client to act; only what that section's data offers. */
  "settingsSection.act": {
    surfaces: ["view"],
    params: Schema.Struct({ action: SettingsSectionAction }),
  },
  /** Saves one of an admitted plugin's view choices; an absent value removes it. */
  "view.setPreference": {
    surfaces: ["view"],
    params: Schema.Struct({
      pluginId: Id,
      key: Schema.String.check(Schema.isMaxLength(128)),
      value: Schema.optionalKey(Schema.Unknown),
    }),
  },
  "settings.set": {
    surfaces: ["settings.page"],
    params: Schema.Struct({ fieldId: Id, value: ExtensionSettingValue }),
  },
  "settings.reset": {
    surfaces: ["settings.page"],
    params: Schema.Struct({ fieldId: Id }),
  },
  /** The tab's own navigation, re-checked by the host against its current state and rules. */
  "browser.navigate": {
    surfaces: ["browser"],
    params: Schema.Struct({
      url: Schema.String.check(Schema.isMaxLength(PREVIEW_URL_MAX_LENGTH)),
    }),
  },
  "browser.reload": { surfaces: ["browser"], params: Schema.Struct({}) },
  /** Pushes another page of the same plugin onto the client's back stack, in the same scope. */
  "page.open": {
    surfaces: ["navigation.page", "settings.page"],
    params: Schema.Struct({ pageId: Id }),
  },
  /** Takes the view to another listed project. The view arrives as an update, or the host refuses. */
  "screenView.go": {
    surfaces: ["screen.view"],
    params: Schema.Struct({ projectId: Id }),
  },
  /** One of the view's own project reads, in a listed project other than the one it stands in. */
  "screenView.readProject": {
    surfaces: ["screen.view"],
    params: FeatureInvokeParams,
  },
  /** Closes the search result the view opened with. The view goes on where it stands. */
  "screenView.closeResult": { surfaces: ["screen.view"], params: Schema.Struct({}) },
  /** Opens a resource from the panel's activity in the client's own screen for it. */
  "workspace.openResource": {
    surfaces: ["workspace.panel", "screen.view"],
    params: Schema.Struct({ resource: WorkspaceResourceSchema }),
  },
  /** Reads a resource's text for the panel's viewer; the client reads it as its own viewer would. */
  "workspace.readResource": {
    surfaces: ["workspace.panel", "screen.view"],
    params: Schema.Struct({ resource: WorkspaceResourceSchema }),
  },
  /**
   * A preview's or device's frames as the host relays them. Frames arrive as `feed`; the response
   * ends the watch. The page gets images only, never the stream's address, access or controls.
   */
  "workspace.watchFrames": {
    surfaces: ["workspace.panel", "screen.view"],
    params: Schema.Struct({ resource: WorkspaceResourceSchema }),
  },
  /** Adds an observation the panel captured to its thread's composer draft. */
  "workspace.attachObservation": {
    surfaces: ["workspace.panel", "screen.view"],
    params: Schema.Struct({ observation: WorkspaceObservationContext }),
  },
  /** One part of a captured image; the last attaches it to the panel's thread draft. */
  "workspace.imagePart": {
    surfaces: ["workspace.panel", "screen.view"],
    params: WorkspaceImagePart,
  },
  /** Opens a source location after the host proves it is the one the panel saw. */
  "workspace.openSource": {
    surfaces: ["workspace.panel", "screen.view"],
    params: Schema.Struct({ location: WorkspaceSourceLocationSchema }),
  },
  "composer.appendText": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct({ text: DraftText, ...ExpectedRevision }),
  },
  "composer.replaceText": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct({ text: DraftText, ...ExpectedRevision }),
  },
  "composer.requestSubmit": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct(ExpectedRevision),
  },
  "composer.requestInteractionMode": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct({ mode: InteractionMode, ...ExpectedRevision }),
  },
  "composer.requestModelSelection": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct({ choice: ModelChoice, ...ExpectedRevision }),
  },
  /** The host editor's caret on the page, so the native menus and voice input act where it is. */
  "composer.select": {
    surfaces: ["composer.surface"],
    params: Schema.Struct({ start: Schema.Int, end: Schema.Int }),
  },
  /** The native composer's remove on one of its draft attachments. */
  "composer.removeAttachment": {
    surfaces: ["composer.surface"],
    params: Schema.Struct({ attachmentId: Id }),
  },
  /** The native composer's Stop. */
  "composer.interrupt": { surfaces: ["composer.surface"], params: Schema.Struct({}) },
  /** Opens the native composer's own model picker; the page never sees the providers. */
  "composer.openModelPicker": { surfaces: ["composer.surface"], params: Schema.Struct({}) },
  /** Runs one offered context codec action through the native composer's own pick. */
  "composer.runContextAction": {
    surfaces: ["composer.surface"],
    params: Schema.Struct({ codecId: Id }),
  },
  "composer.requestCompact": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct({}),
  },
  "composer.startTurn": {
    surfaces: ["command", "composer.surface"],
    params: Schema.Struct({
      text: DraftText,
      interactionMode: Schema.optionalKey(InteractionMode),
      implementsPlanId: Schema.optionalKey(Id),
      newThread: Schema.optionalKey(Schema.Struct({ title: Label })),
    }),
  },
} as const satisfies Record<
  string,
  {
    readonly surfaces: ReadonlyArray<PluginRuntimeSurface>;
    readonly params: Schema.Top;
  }
>;
export type PluginRuntimeMethod = keyof typeof PluginRuntimeMethods;
/** Methods that stream frames to the page before their response. */
export type PluginRuntimeFeedMethod =
  | "feature.watch"
  | "feature.watchProjectCollection"
  | "workspace.watchFrames";
export const isPluginRuntimeFeedMethod = (
  method: PluginRuntimeMethod,
): method is PluginRuntimeFeedMethod =>
  method === "feature.watch" ||
  method === "feature.watchProjectCollection" ||
  method === "workspace.watchFrames";
/** Methods whose calls the host authorizes as a feature caller. */
export const isPluginRuntimeFeatureMethod = (method: PluginRuntimeMethod) =>
  method === "feature.invoke" ||
  method === "feature.command" ||
  method === "feature.watch" ||
  method === "feature.watchProjectCollection";
/** Methods that edit the host's composer; only a command mount with a composer may call them. */
export type PluginRuntimeComposerMethod = Extract<PluginRuntimeMethod, `composer.${string}`>;
export const isPluginRuntimeComposerMethod = (
  method: PluginRuntimeMethod,
): method is PluginRuntimeComposerMethod => method.startsWith("composer.");
export type PluginRuntimeParams<M extends PluginRuntimeMethod> =
  (typeof PluginRuntimeMethods)[M]["params"]["Type"];

const Method = Schema.Literals(
  Object.keys(PluginRuntimeMethods) as [PluginRuntimeMethod, ...PluginRuntimeMethod[]],
);
const RequestId = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const FeedSeq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** From the runtime page to the host. */
export const PluginRuntimeOutbound = Schema.Union([
  Schema.TaggedStruct("ready", {}),
  Schema.TaggedStruct("mounted", {}),
  Schema.TaggedStruct("failed", {
    reason: Schema.Literals(["unavailable", "incompatible", "load-failed", "crashed"]),
  }),
  Schema.TaggedStruct("request", {
    id: RequestId,
    method: Method,
    params: Schema.Unknown,
    /** Who asks, on a screen view, whose owner changes while it is mounted. */
    asked: Schema.optionalKey(ScreenViewAsker),
  }),
  /** The plugin drew its screen view. Posted once for each page load, after `mounted`. */
  Schema.TaggedStruct("screenViewReady", {}),
  Schema.TaggedStruct("cancel", { id: RequestId }),
  /** The page applied a watch's frame; the host sends the next one only after this. */
  Schema.TaggedStruct("feedAck", { id: RequestId, seq: FeedSeq }),
  /** What the plugins around a host view ask of its rows; null once none does. */
  Schema.TaggedStruct("arrangement", { arrangement: Schema.NullOr(Arrangement) }),
  /** Whether the page currently places the host's built-in view; false once a replacement drops it. */
  Schema.TaggedStruct("original", {
    shown: Schema.Boolean,
    /** Where the placeholder starts, in CSS pixels from the page's top, while it is shown. */
    top: Schema.optionalKey(
      Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })),
    ),
  }),
  /** The page's content height in CSS pixels, for a host that sizes the page to it. */
  /** How a command run ended, once. */
  /** How the admitted intent hooks answered a send, once. */
  Schema.TaggedStruct("intentResult", {
    result: Schema.Union([
      Schema.Struct({
        decision: Schema.Literal("allow"),
        text: Schema.optionalKey(DraftText),
        dispatchMode: Schema.optionalKey(DispatchMode),
      }),
      Schema.Struct({
        decision: Schema.Literal("reject"),
        message: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)),
        contributionId: Schema.optionalKey(Id),
      }),
    ]),
  }),
  /** How the codecs answered a composer context mount, once. */
  Schema.TaggedStruct("contextResult", { result: ComposerContextAnswer }),
  /** How a drafts history's recovery of one outbox message ended. Nothing is sent because of it. */
  Schema.TaggedStruct("draftsSettle", { id: Id, arrived: Schema.Boolean }),
  /** A drafts mount's answer to one step, by its `seq`. */
  Schema.TaggedStruct("draftsResult", DraftsResult.fields),
  /** A drafts mount's answer to one rewind question, by its `seq`. */
  Schema.TaggedStruct("draftsRewindResult", DraftsRewindResult.fields),
  Schema.TaggedStruct("commandResult", {
    result: Schema.Literals(["completed", "unavailable", "changed", "failed"]),
  }),
  /** A sidebar collection page's answer for one input revision. */
  Schema.TaggedStruct("collection", { result: SidebarCollectionRuntimeResult }),
  /** Lines a file preview page asks to quote. The host quotes them from the text it sent. */
  Schema.TaggedStruct("quote", {
    startLine: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    endLine: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  /** A rows page's sizes for one layout revision. */
  Schema.TaggedStruct("rowSizes", { sizes: PluginRowSizes }),
  Schema.TaggedStruct("size", {
    height: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })),
  }),
  Schema.TaggedStruct("searchResults", SearchResults.fields),
]);
export type PluginRuntimeOutbound = typeof PluginRuntimeOutbound.Type;

/** From the host to the runtime page. */
export const PluginRuntimeInbound = Schema.Union([
  Schema.TaggedStruct("mount", {
    mount: PluginRuntimeMount,
    theme: Schema.Literals(["light", "dark"]),
    locale: Schema.String.check(Schema.isMaxLength(64)),
  }),
  Schema.TaggedStruct("response", { id: RequestId, result: Schema.Unknown }),
  /** The app's appearance changed while the page is mounted, override included. */
  Schema.TaggedStruct("theme", { theme: Schema.Literals(["light", "dark"]) }),
  /** One frame of a running watch, in order. The page answers `feedAck` once it applied it. */
  Schema.TaggedStruct("feed", { id: RequestId, seq: FeedSeq, update: Schema.Unknown }),
  /** New data for a mounted host view. */
  Schema.TaggedStruct("update", { data: HostViewData }),
  /** A mounted code view's review data and grants as they are now, for the same head and commit. */
  Schema.TaggedStruct("codeView", PullRequestCodeViewData.fields),
  /** The native draft as it is now, for a mounted composer part. */
  Schema.TaggedStruct("composerUpdate", {
    composer: PluginRuntimeComposer,
    thread: Schema.NullOr(PluginRuntimeComposerThread),
    editor: Schema.NullOr(ComposerEditorState),
  }),
  /** The native built-in rows' height, which a thread-details page keeps clear for them. */
  Schema.TaggedStruct("originalHeight", {
    height: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })),
  }),
  /** A settings section's data as the client reads it now, for the control the page draws. */
  Schema.TaggedStruct("sectionBody", { body: SettingsSectionBody }),
  /** What now applies to each field of a mounted settings page, after a save from anywhere. */
  Schema.TaggedStruct("settings", { values: Schema.Record(Id, PluginSettingState) }),
  /** What a mounted browser mount's tab now shows and allows. */
  Schema.TaggedStruct("browser", { data: BrowserViewData }),
  /** A mounted host view's plugins' saved choices, after a save or once the host has read them. */
  Schema.TaggedStruct("viewPreferences", { preferences: ViewPreferenceSnapshotSchema }),
  /** New threads for a mounted sidebar collection page. */
  Schema.TaggedStruct("collection", { input: SidebarCollectionRuntimeInput }),
  /** A workspace panel's activity, each time the work it shows changes. */
  Schema.TaggedStruct("activity", { snapshot: ActivitySnapshotSchema }),
  /** The whole state of a mounted screen view, each time its place, hand, trip or connection changes. */
  Schema.TaggedStruct("screenView", { state: ScreenViewState }),
  /** One step of a drafts mount, with the drafts and stored versions as they are now. */
  Schema.TaggedStruct("draftsTick", DraftsTick.fields),
  /** A question about the host's rewind copies for a drafts mount's history. */
  Schema.TaggedStruct("draftsRewind", DraftsRewind.fields),
  /** The rows a rows page now shows, and where. */
  Schema.TaggedStruct("rows", { layout: PluginRowsLayout }),
  /** A search mount's query. An empty query only cancels the previous one. */
  Schema.TaggedStruct("query", {
    seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    query: Schema.String.check(Schema.isMaxLength(256)),
  }),
]);
export type PluginRuntimeInbound = typeof PluginRuntimeInbound.Type;

const parse = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) => {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(schema), {
    onExcessProperty: "error",
  });
  return (raw: string): S["Type"] | null => {
    if (raw.length > PLUGIN_RUNTIME_MESSAGE_LIMIT) return null;
    try {
      return decode(raw);
    } catch {
      return null;
    }
  };
};
export const decodePluginRuntimeOutbound = parse(PluginRuntimeOutbound);
export const decodePluginRuntimeInbound = parse(PluginRuntimeInbound);

/** The runtime page's address on a server. Null when the address cannot carry it safely. */
export function pluginRuntimeUrl(httpBaseUrl: string): string | null {
  const url = URL.parse(PLUGIN_RUNTIME_PATH, httpBaseUrl);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  if (url.username || url.password) return null;
  return url.href;
}

/** Whether a top-level load is the runtime page itself, wherever its server sends it. */
export function isPluginRuntimeUrl(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    url.pathname === PLUGIN_RUNTIME_PATH
  );
}

/**
 * Whether a web view's top-level load start begins a new runtime page. iOS reports a jump within
 * the page, as to an anchor, as a load start, yet the document and its work stay. A reload (or any
 * start where the client knows a document loads), or a start with no fragment on either side, is a
 * new page.
 */
export function startsNewPluginRuntimePage(
  previous: string | null,
  next: string,
  reload: boolean,
): boolean {
  if (previous === null || reload) return true;
  const cut = (url: string) => {
    const at = url.indexOf("#");
    return at === -1
      ? { document: url, fragment: false }
      : { document: url.slice(0, at), fragment: true };
  };
  const before = cut(previous);
  const after = cut(next);
  return before.document !== after.document || (!before.fragment && !after.fragment);
}

const encodeInbound = Schema.encodeSync(Schema.fromJsonString(PluginRuntimeInbound));

/** JavaScript that hands one host message to the runtime page. Nothing in it can end a script. */
export function pluginRuntimeDelivery(message: PluginRuntimeInbound): string {
  const json = JSON.stringify(encodeInbound(message)).replaceAll("<", "\\u003c");
  // oxlint-disable-next-line t3code/no-untranslated-copy -- JavaScript executed by the runtime page.
  return `window.dispatchEvent(new MessageEvent("t3-plugin-runtime",{data:${json}}));true;`;
}

export const PLUGIN_RUNTIME_EVENT = "t3-plugin-runtime";
