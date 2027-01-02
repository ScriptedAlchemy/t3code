import { NativeComposerPages } from "../../federation/NativeComposerPages";
import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import type { ComposerTextPaste } from "../../native/T3ComposerEditor.types";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { skillReloadRefresh } from "@t3tools/client-runtime/providerSkills";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomValue } from "@effect/atom-react";
import { clampFileAttachmentUploadBytes } from "@t3tools/client-runtime/state/attachments";
import { pastedTextDisposition, replaceTextSelection } from "@t3tools/client-runtime/text-paste";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2PromptSuggestion } from "@t3tools/contracts/orchestrationV2";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import type { ServerConfig as T3ServerConfig } from "@t3tools/contracts/server";
import { hasProviderUsageLimits, isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { isForkComposerCommand } from "@t3tools/shared/composerTrigger";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import type { ComponentProps, ReactNode } from "react";
import {
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Keyboard, Platform, View } from "react-native";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";
import Animated, {
  type AnimatedRef,
  FadeIn,
  FadeOut,
  ReduceMotion,
  type SharedValue,
  useAnimatedReaction,
} from "react-native-reanimated";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { armAgentAwarenessLiveActivityForLocalWork } from "../agent-awareness/remoteRegistration";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  type ComposerDraftInsertion,
  captureComposerDraftInsertion,
  insertComposerDraftContext,
  insertComposerDraftText,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
  composerContextImportsAtom,
  getComposerDraftAfterSelection,
  useComposerDraft,
  useComposerDraftResetGeneration,
  waitForComposerContextImport,
} from "../../state/use-composer-drafts";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getQueuedRunEdit,
  keptQueuedEditAttachments,
  type QueuedRunEdit,
} from "../../state/queued-run-edit";
import type { ComposerDocumentAttachment } from "../../lib/composerContext";
import { useProject, useProjects, useVisibleThreadShells } from "../../state/entities";
import { useMentionableEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useEnvironmentScopeDenied } from "../../state/session";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import { usePluginCommands } from "../plugins/usePluginCommands";
import { usePluginContextCodecs } from "../plugins/usePluginContextCodecs";
import { hostDraftAttachments } from "@t3tools/client-runtime/pluginRuntime/hostThumbnails";
import { useDraftThumbnails } from "../plugins/useDraftThumbnails";
import { readCommandPlan, startCommandTurn } from "../plugins/pluginCommandTurns";
import { useLegacyPlanModeState } from "./use-legacy-plan-mode-enabled";
import { waitForThreadShell } from "./threadForkNavigation";
import {
  planModeOffered,
  providerOffersCompaction,
} from "@t3tools/client-runtime/pluginRuntime/commandRules";
import { gatedSendStillCurrent } from "@t3tools/client-runtime/pluginRuntime/intentRules";
import { type PreparedSendContext } from "@t3tools/client-runtime/pluginRuntime/composerContext";
import {
  hostContextActions,
  receiptsStillCurrent,
} from "@t3tools/client-runtime/pluginRuntime/contextRules";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { selectThreadModel } from "../../state/thread-model-selection";
import { useThreadPluginActions } from "./useThreadPluginActions";
import { ComposerAddSecretSheet } from "./ComposerAddSecretSheet";
import { useSecurePastedKeys } from "./useSecurePastedKeys";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import {
  ComposerAttachmentStrip,
  ComposerAttachmentThumbnail,
} from "../../components/ComposerAttachmentStrip";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  COMPOSER_TRANSITION_DURATION_MS,
  ComposerSurface,
  INLINE_EDITOR_MIN_WIDTH,
  useComposerChrome,
  useCompactComposerEditor,
} from "../../components/ComposerSurface";
import { fileRoutePathSegments } from "../files/filePath";
import { ComposerActionButton, ComposerInlineControl } from "../../components/ComposerToolbar";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import {
  composerStripAttachments,
  type DraftComposerFileAttachment,
  type ComposerMediaSource,
} from "../../lib/composerImages";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import {
  buildModelOptions,
  findSelectedModel,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { Menu } from "../../components/ui/Menu";
import {
  composerRunsDraftLocally,
  FORK_UNAVAILABLE,
  type ActiveTurnComposerAction,
  type ForkLatest,
} from "@t3tools/client-runtime/state/composer-dispatch";
import type { FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  resolveComposerSendPresentation,
  type ComposerSendPresentation,
} from "./composerSendPresentation";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";
import { watchShownPage } from "./threadForkNavigation";
import { useComposerCommandMenu } from "./use-composer-command-menu";
import type { ComposerEnvironmentCandidate } from "@t3tools/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../voice-input/ComposerDictationControl";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { rawAudioChoiceAtom } from "../voice-input/VoiceInputProvider";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { attachVoiceRecording } from "../voice-input/rawAudio";
import { hasEnvironmentVoiceCapture } from "../voice-input/voiceDestination";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "./ThreadSettingsSheet";
import { perfProbe } from "../development/perf-probe-hooks";
import {
  useThreadSettingsSheetPresentation,
  type NavigationWithFinishTransitioning,
} from "./use-thread-settings-sheet-presentation";

export const COMPOSER_COLLAPSED_CHROME = 60;
export const THREAD_COMPOSER_BOTTOM_GUTTER = COMPOSER_BOTTOM_GUTTER;

const NO_MACHINES: ReadonlyArray<ComposerEnvironmentCandidate> = [];

export interface ThreadComposerProps {
  readonly isDraft?: boolean;
  readonly canOperateThread: boolean;
  readonly placeholder: string;
  /** The provider's predicted next prompt; a space typed into the empty composer inserts it. */
  readonly promptSuggestion?: OrchestrationV2PromptSuggestion | null;
  readonly contentMaxWidth?: number;
  readonly draftControls?: ReactNode;
  readonly commandMenuStyle?: ComponentProps<typeof Animated.View>["style"];
  readonly bottomInset?: number;
  /** The editor row, and its height on the UI thread, which leads the row's layout while it animates. */
  readonly rowRef?: AnimatedRef<Animated.View>;
  readonly rowHeight?: SharedValue<number | null>;
  readonly connectionState: RemoteClientConnectionState;
  readonly environmentLabel: string | null;
  readonly selectedThread: EnvironmentThreadShell;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly hasCompactableConversation: boolean;
  /** Set while the next send compacts the thread first. */
  readonly compactBeforeSend?: {
    readonly tokens: number;
    readonly keepFullHistory: boolean;
    readonly toggleKeepFullHistory: () => void;
  } | null;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  /** Makes this thread or draft a captain; absent where `/captain` is unavailable. */
  readonly onBecomeCaptain?: (() => void) | undefined;
  readonly onForkLatest?: ForkLatest | undefined;
  readonly offersSideChat?: boolean;
  readonly serverConfig: T3ServerConfig | null;
  readonly queueCount: number;
  readonly activeThreadBusy: boolean;
  /** Sending declines these approvals and redirects the agent, so `/side` is plain text. */
  readonly approvalsToDecline?: ReadonlyArray<Pick<ThreadPendingApproval, "requestId">> | undefined;
  readonly canStopThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sendBlockedReason?: string | null;
  readonly interactionLocked?: boolean;
  readonly draftKey?: string;
  readonly queuedEdit?: {
    readonly edit: QueuedRunEdit;
    readonly saving: boolean;
    readonly onRemoveExistingAttachment: (attachmentId: string) => void;
  } | null;
  readonly followUpBehavior: FollowUpBehavior;
  readonly canSteerActiveTurn: boolean;
  readonly hidden: boolean;
  readonly editorRef?: RefObject<ComposerEditorHandle | null>;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<boolean>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  /** Present while the thread's queue is held. */
  readonly onResumeQueue: (() => Promise<void>) | null;
  /** `stillSendable` reports whether the draft is unchanged after any wait before sending. */
  readonly onSendMessage: (
    followUp?: ActiveTurnComposerAction,
    stillSendable?: () => boolean,
    /** Receipts read for this send in place of the draft's plugin records. */
    preparedContext?: PreparedSendContext<OrchestrationMessageContext | undefined>,
  ) => Promise<MessageId | null>;
  /** Opens the limits panel; false when the provider reports none. */
  readonly onShowUsageLimits: () => boolean;
  readonly canSwitchProvider: boolean;
  readonly onUpdateInteractionMode?: (interactionMode: ProviderInteractionMode) => void;
  /** Sends text on its own, leaving the draft alone; for plugin commands' compaction and turns. */
  readonly onSendCommand?: (
    text: string,
    options?: { readonly interactionMode?: ProviderInteractionMode },
  ) => Promise<MessageId | null>;
  /** Sets the draft's interaction mode, for a plugin command that asks to. */
  readonly onChooseInteractionMode?: (interactionMode: ProviderInteractionMode) => void;
  /**
   * A new thread's draft keeps its model in its own flow, not on a thread, so a plugin command's
   * pick goes there, by the model option's key.
   */
  readonly onChooseModelKey?: (key: string) => void;
  readonly onHeightChange?: (height: number) => void;
  readonly onEditorFocusChange?: (focused: boolean) => void;
}

const COMPOSER_ATTACHMENT_ENTERING =
  Platform.OS === "android"
    ? FadeIn.duration(160)
    : FadeIn.delay(COMPOSER_TRANSITION_DURATION_MS).duration(160).reduceMotion(ReduceMotion.System);

const FOLLOW_UP_ACTION_LABEL = {
  queue: msg({ context: "verb, send after the current turn" })`Queue`,
  steer: msg("Steer now"),
  restart: msg("Restart turn"),
} as const;

const FOLLOW_UP_ACTION_SUBTITLE = {
  queue: msg("Run after the current turn"),
  steer: msg("Interrupt what the agent is doing"),
  restart: msg("Start the turn over with this message"),
} as const;

function SendActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly presentation: ComposerSendPresentation;
  readonly disabled: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { presentation } = props;
  const gt = useGT();
  const m = useMessages();
  const button = (
    <ComposerActionButton
      accessibilityLabel={props.accessibilityLabel}
      size={props.size}
      icon={presentation.icon}
      variant="primary"
      disabled={props.disabled}
      onPress={() => props.onSend()}
    />
  );
  if (!presentation.offersFollowUpChoice || presentation.action === null || props.disabled) {
    return button;
  }
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <Menu
      accessibilityLabel={gt`Choose how to send this message`}
      shouldOpenOnLongPress
      actions={actions.map((action) => ({
        id: action,
        title: m(FOLLOW_UP_ACTION_LABEL[action]),
        subtitle: m(FOLLOW_UP_ACTION_SUBTITLE[action]),
        state: action === presentation.action ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) =>
        props.onSend(nativeEvent.event as ActiveTurnComposerAction)
      }
    >
      {button}
    </Menu>
  );
}

export const ThreadComposer = function ThreadComposer(props: ThreadComposerProps) {
  const gt = useGT();
  const messages = useMessages();
  const projectRef = scopeProjectRef(props.environmentId, props.selectedThread.projectId);
  const project = useProject(projectRef);
  const pluginActions = useThreadPluginActions(props.serverConfig, "composer-actions", {
    ...projectRef,
    threadId: props.isDraft ? undefined : props.selectedThread.id,
  });
  const projects = useProjects();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const composerPanel = materialTheme["--color-composer-panel"];
  const navigation = useNavigation();
  const foregroundColor = useUniwindTheme()["--color-foreground"];
  const bodyText = useComposerTextRole();
  const fallbackInputRef = useRef<ComposerEditorHandle>(null);
  const inputRef = props.editorRef ?? fallbackInputRef;
  const { rowRef, rowHeight } = props;
  const acceptedSuggestionRef = useRef<string | null>(null);
  const [isFocused, setIsFocused] = useState(false);
  const settingsRoutePresentedRef = useRef(false);
  const settingsSheetPresentation = useThreadSettingsSheetPresentation({
    editorRef: inputRef,
    onPresent: () => {
      if (settingsRoutePresentedRef.current) return;
      settingsRoutePresentedRef.current = true;
      // The draft composer edits the new-task flow, which owns its own settings route.
      navigation.dispatch(
        props.isDraft
          ? StackActions.push("NewTaskThreadSettings")
          : StackActions.push("ThreadSettingsSheet", {
              environmentId: props.environmentId,
              threadId: props.selectedThread.id,
              draftKey: composerDraftKey,
            } satisfies ExistingThreadSettingsRouteParams),
      );
    },
  });
  const disposeSettingsSheetPresentation = useEffectEvent(settingsSheetPresentation.dispose);
  const wasExpandedBeforePreviewRef = useRef(false);
  const inFlightThreadIdsRef = useRef(new Set<string>());

  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const composerOwnerKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerDraftKey = props.draftKey ?? composerOwnerKey;
  // Null once this composer closes, so a send that waited on plugins can tell it moved on.
  const latestComposerDraftKey = useRef<string | null>(composerDraftKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a send that waited on plugin hooks checks the draft it came from is still the one shown
  useLayoutEffect(() => {
    latestComposerDraftKey.current = composerDraftKey;
    return () => {
      latestComposerDraftKey.current = null;
    };
  });
  const readResetGeneration = useComposerDraftResetGeneration(composerDraftKey);
  const {
    text: draftMessage,
    attachments: draftAttachments,
    context: draftContext,
  } = useComposerDraft(composerDraftKey);
  const queuedEdit = props.queuedEdit ?? null;
  const ownsActiveDraft = () =>
    props.isDraft || getQueuedRunEdit(composerOwnerKey)?.runId === queuedEdit?.edit.runId;
  const queuedEditAttachments =
    queuedEdit === null ? [] : keptQueuedEditAttachments(queuedEdit.edit, draftContext);
  const hasContent =
    draftMessage.trim().length > 0 ||
    draftAttachments.length > 0 ||
    queuedEditAttachments.length > 0;
  const showStopAction = !hasContent && props.canStopThread && queuedEdit === null;
  const onResumeQueue = props.onResumeQueue;
  const [resumingQueue, setResumingQueue] = useState(false);
  const showResumeAction =
    !hasContent && !showStopAction && queuedEdit === null && onResumeQueue !== null;
  const handleResumeQueue = async () => {
    if (resumingQueue || onResumeQueue === null) return;
    setResumingQueue(true);
    await onResumeQueue();
    setResumingQueue(false);
  };

  const operateDenied = useEnvironmentScopeDenied(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const stripAttachments = composerStripAttachments(
    draftAttachments,
    (attachment) => uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)],
  );
  const attachmentsUploading =
    props.connectionState === "connected" &&
    composerAttachmentsStillUploading({
      environmentId: props.environmentId,
      attachments: draftAttachments,
      serverConfig: props.serverConfig,
      states: uploadStates,
    });
  const currentModelSelection = props.selectedThread.modelSelection;
  const workspaceConfig = serverConfigForCwd(props.serverConfig, props.projectCwd);
  const modelUnavailable =
    props.connectionState === "connected" &&
    isModelSelectionUnavailable(
      workspaceConfig,
      currentModelSelection,
      props.selectedThread.projectId,
    );
  const selectedProviderStatus =
    workspaceConfig?.providers.find((p) => p.instanceId === currentModelSelection.instanceId) ??
    null;
  const openDraftDocument = (attachment: ComposerDocumentAttachment) => {
    Keyboard.dismiss();
    navigation.navigate("ThreadAttachment", {
      environmentId: String(props.environmentId),
      threadId: String(props.selectedThread.id),
      attachmentId: attachment.attachmentId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: String(attachment.sizeBytes),
      draftKey: composerDraftKey,
    });
  };
  const { onSendMessage, onChangeDraftMessage, onShowUsageLimits } = props;
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  // Updating a queued message saves `/usage-limits` as its text.
  const usageLimitsOffered =
    queuedEdit === null &&
    selectedProviderStatus !== null &&
    hasProviderUsageLimits(
      selectedProviderStatus.driver,
      props.serverConfig?.providers ?? [],
      props.serverConfig?.usageLimitSources ?? [],
    );
  const approvalsToDecline = props.approvalsToDecline ?? [];
  const redirectsApproval = approvalsToDecline.length > 0;
  const handlesFork = queuedEdit === null && !redirectsApproval;
  const draftRunsLocally = composerRunsDraftLocally({
    text: draftMessage,
    holdsOnlyText: draftAttachments.length === 0,
    // A redirect's text answers its approval, so `/side` there is that text.
    sideChat: !redirectsApproval,
    usageLimits: usageLimitsOffered,
    codexFeedback: selectedProviderStatus?.driver === "codex",
    fork: handlesFork && draftContext === undefined,
    freshSession: props.onFreshSession !== undefined && draftContext === undefined,
    captain: props.onBecomeCaptain !== undefined && draftContext === undefined,
  });
  const sendPresentation = resolveComposerSendPresentation(
    {
      editingQueuedMessage: queuedEdit !== null,
      running: props.activeThreadBusy && !draftRunsLocally,
      canSteer: props.canSteerActiveTurn,
      followUpBehavior: props.followUpBehavior,
      deliveryDeferred:
        !draftRunsLocally &&
        (props.connectionState !== "connected" || props.queueCount > 0 || attachmentsUploading),
    },
    messages,
  );
  const sendLabel = sendPresentation.label;
  const openUsageLimits = () => {
    const shown = onShowUsageLimits();
    if (!shown) {
      Dialog.alert(
        gt`Usage limits unavailable`,
        gt`This provider does not currently report limits.`,
      );
    }
    return shown;
  };

  const lockedProviderInstanceId = props.canSwitchProvider
    ? undefined
    : currentModelSelection.instanceId;
  const modelOptions = buildModelOptions(
    workspaceConfig,
    currentModelSelection,
    lockedProviderInstanceId,
    props.selectedThread.projectId,
  );
  // Mentions name any model for the agent, so they aren't limited to models this thread can switch to.
  const mentionModelOptions =
    lockedProviderInstanceId === undefined
      ? modelOptions
      : buildModelOptions(
          workspaceConfig,
          currentModelSelection,
          undefined,
          props.selectedThread.projectId,
        );
  const mentionableEnvironments = useMentionableEnvironments();
  const supportsPastedSecretFiles = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.pastedSecretFiles === true,
  );
  const mayStorePastedSecret = useAtomValue(
    serverEnvironment.storePastedSecret.permissionAtom(props.environmentId),
  );
  const canAddSecret = props.canOperateThread && mayStorePastedSecret && supportsPastedSecretFiles;
  const offerToSecurePastedKeys = useSecurePastedKeys({
    environmentId: props.environmentId,
    threadId: props.selectedThread.id,
    draftKey: composerDraftKey,
    canStore: canAddSecret,
    canFill: props.canOperateThread,
  });
  const [addingSecret, setAddingSecret] = useState<{
    readonly target: ComposerDraftInsertion;
    readonly takenNames: readonly string[];
  } | null>(null);
  // A caret, never a selection: edits made while the sheet is open must not be replaced.
  const openAddSecret = (target: ComposerDraftInsertion) =>
    setAddingSecret({
      target: { ...target, end: target.start },
      takenNames: pastedSecretReferenceFiles(target.text).map((ref) => ref.name),
    });
  const insertSecretReference = (reference: string) => {
    const target = addingSecret?.target;
    if (!target) return;
    const prefix = leadingBoundary(target.text, target.start);
    insertComposerDraftText(composerDraftKey, `${prefix}${reference} `, target);
  };
  const composerMenu = useComposerCommandMenu({
    projects,
    draftMessage: draftMessage,
    ownerKey: composerDraftKey,
    environmentId: props.environmentId,
    threadShells: useVisibleThreadShells(draftMessage.includes("@")),
    environments: offersLinkedEnvironments(props.serverConfig)
      ? mentionableEnvironments
      : NO_MACHINES,
    linkedEnvironments: useLinkedEnvironments(props.environmentId),
    currentThreadId: props.selectedThread.id,
    projectCwd: props.projectCwd,
    pullRequestProjectId: props.serverConfig ? (project?.id ?? null) : null,
    pullRequestRepository: project?.repositoryIdentity?.displayName ?? null,
    threadPullRequests: props.selectedThread.pullRequests,
    selectedProviderStatus,
    pluginSkills: props.serverConfig?.pluginSkills,
    hasThread: !props.isDraft,
    hasCompactableConversation: props.hasCompactableConversation,
    onChangeDraftMessage: props.onChangeDraftMessage,
    onUpdateInteractionMode:
      selectedProviderStatus?.showInteractionModeToggle === false
        ? undefined
        : props.onUpdateInteractionMode,
    offersUsageLimits: usageLimitsOffered,
    onUsageLimits:
      usageLimitsOffered && draftAttachments.length === 0 ? openUsageLimits : undefined,
    onOpenModelPicker: settingsSheetPresentation.open,
    onOpenWrapped: () => (navigation as { navigate: (name: string) => void }).navigate("Wrapped"),
    modelOptions: mentionModelOptions,
    modelProviders: props.serverConfig?.providers,
    ...(props.onFreshSession === undefined ? {} : { onFreshSession: props.onFreshSession }),
    onBecomeCaptain: props.onBecomeCaptain,
    onForkLatest:
      props.onForkLatest &&
      (async (consume) => props.onForkLatest?.(() => !nativePasteSubmit.isPending() && consume())),
    offersSideChat: props.offersSideChat === true,
    ...(canAddSecret ? { onAddSecret: openAddSecret } : {}),
  });
  const rawAudioEnabled = useAtomValue(rawAudioChoiceAtom);
  const showingAudioHint = useRef(false);
  const closeInspectorSheet = use(InspectorSheetContext);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const maxAudioBytes =
    props.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const acceptsAudio =
    hasEnvironmentVoiceCapture &&
    maxAudioBytes !== undefined &&
    findSelectedModel(selectedProviderStatus ?? undefined, currentModelSelection.model)
      ?.supportsAudioInput === true;
  const composerLocked = props.interactionLocked === true || queuedEdit?.saving === true;
  const voiceInput = useVoiceInputController({
    disabled: composerLocked,
    ownerKey: composerDraftKey,
    recordingHandler:
      acceptsAudio && rawAudioEnabled
        ? (uri, { signal, durationMillis }) =>
            attachVoiceRecording({
              driver: selectedProviderStatus?.driver,
              selectableModels: modelOptions
                .filter((option) => !option.isHidden)
                .map((option) => ({
                  driver: option.providerDriver,
                  supportsAudioInput: option.supportsAudioInput,
                })),
              capabilities: props.serverConfig?.environment.capabilities,
              durationMillis,
              draftKey: composerDraftKey,
              uri,
              signal,
              maxBytes: maxAudioBytes,
              readExistingCount: () => {
                if (!queuedEdit) return 0;
                const edit = getQueuedRunEdit(composerOwnerKey);
                if (edit?.runId !== queuedEdit.edit.runId) return null;
                return keptQueuedEditAttachments(
                  edit,
                  getComposerDraftSnapshot(composerDraftKey).context,
                ).length;
              },
            })
        : null,
    label: props.selectedThread.title || gt`Untitled thread`,
    readDraftMessage: () => getComposerDraftSnapshot(composerDraftKey).text,
    waitForDraft: (signal) => waitForComposerContextImport(composerDraftKey, signal),
    readResetGeneration,
    selection: composerMenu.selection,
    readSelection: () => captureComposerDraftInsertion(composerDraftKey),
    hidden: props.hidden,
    onChangeDraftMessage: (text, selection) => {
      setComposerDraftText(composerDraftKey, text);
      rememberComposerDraftSelection(composerDraftKey, text, selection);
    },
    onChangeSelection: composerMenu.onSelectionChange,
  });
  const startVoiceInput = () => {
    if (showingAudioHint.current) return;
    if (!acceptsAudio || rawAudioEnabled !== undefined) return voiceInput.start();
    showingAudioHint.current = true;
    const dismiss = () => {
      showingAudioHint.current = false;
    };
    void savePreferences({ rawAudioEnabled: false });
    Dialog.alert(
      gt`Raw audio`,
      gt`This model accepts audio. You can turn on raw audio in Voice settings.`,
      [
        { text: gt`Cancel`, style: "cancel", onPress: dismiss },
        {
          text: gt`Voice settings`,
          onPress: () => {
            dismiss();
            const openVoice = () => navigation.navigate("SettingsVoice");
            if (closeInspectorSheet) closeInspectorSheet(openVoice);
            else openVoice();
          },
        },
        {
          text: gt`Start dictation`,
          onPress: () => {
            dismiss();
            voiceInput.start();
          },
        },
      ],
      { onDismiss: dismiss },
    );
  };
  const isEditorLocked = composerLocked || voiceInput.freezesEditor;
  const isSubmissionLocked = composerLocked || voiceInput.blocksSubmission;
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    messages,
    voiceInput.rawAudio,
  );
  const isRecordingDictation = voiceInput.state.phase === "recording";
  const showDictationLevel =
    isRecordingDictation ||
    voiceInput.state.phase === "transcribing" ||
    voiceInput.state.phase === "post-processing";
  // The spoken message is the content, so Send takes the slot an empty draft gives to Stop or Resume.
  const dictationOwnsSend = isRecordingDictation || voiceInput.sendPending;
  const isExpanded = isFocused || settingsSheetPresentation.keepsComposerExpanded;
  const showAttachmentStrip =
    isExpanded ||
    stripAttachments.some((attachment) => voiceMessageDuration(attachment) !== null) ||
    queuedEditAttachments.some((attachment) => voiceMessageDuration(attachment) !== null);
  const [replacedSuggestion, setReplacedSuggestion] = useState<{
    runId: RunId | undefined;
    height: number;
    rowWidth: number;
  } | null>(null);
  const offeredPromptSuggestion =
    draftMessage.length === 0 ? (props.promptSuggestion?.text ?? null) : null;
  const editorPlaceholder = offeredPromptSuggestion ?? props.placeholder;
  const editorPlaceholderHint = offeredPromptSuggestion === null ? undefined : gt`Space to use`;
  const { usesLargeControls, paddingVertical: surfacePaddingVertical } = useComposerChrome();
  const showsCommandMenu =
    !isEditorLocked &&
    composerMenu.trigger !== null &&
    composerMenu.trigger !== undefined &&
    (composerMenu.items.length > 0 || composerMenu.trigger.kind === "pull-request");
  const dictationError =
    voiceInput.state.phase === "error" &&
    (!showsCommandMenu || voiceInput.state.errorCode !== "no-speech") ? (
      <ComposerDictationError
        floating={!showsCommandMenu}
        error={voiceInput.state.error}
        code={voiceInput.state.errorCode}
        onRetry={voiceInput.retry}
        onDismiss={voiceInput.cancel}
      />
    ) : null;
  const [compactRowWidth, setCompactRowWidth] = useState(0);
  const compactAttachmentLimit = compactRowWidth >= 500 ? 3 : 1;
  // Animate only while typing; a thread switch or restored draft lands in place.
  const compactEditor = useCompactComposerEditor(
    bodyText,
    draftMessage.length > 0 || offeredPromptSuggestion !== null,
    Platform.OS === "ios" && isFocused,
    // Kept through a clear too: the editor reports the offer's own height only frames later.
    replacedSuggestion &&
      replacedSuggestion.runId === props.promptSuggestion?.runId &&
      replacedSuggestion.rowWidth === compactRowWidth
      ? replacedSuggestion.height
      : 0,
  );
  useAnimatedReaction(
    () => compactEditor.rowHeight.get(),
    (height) => rowHeight?.set(height),
  );
  const nativePasteSubmit = useSubmitAfterNativeImages({
    draftKey: composerDraftKey,
    readResetGeneration,
    blocked: voiceInput.blocksSubmission,
    // Saving a queued edit declines nothing.
    approvals: queuedEdit === null ? approvalsToDecline : undefined,
    onPasteImages: props.onNativePasteImages,
    onSubmit: (followUp) => {
      if (canSend) void handleSend(followUp);
    },
  });

  const { pendingImages: pendingNativeImageCount, pendingText: pendingPastedTextAttachmentCount } =
    nativePasteSubmit;
  const hasEditingAttachments =
    queuedEditAttachments.length > 0 || stripAttachments.length > 0 || pendingNativeImageCount > 0;
  const attachmentBlockReason = composerAttachmentUploadBlockReason(
    {
      environmentId: props.environmentId,
      attachments: draftAttachments,
      connected: props.connectionState === "connected",
      serverConfig: props.serverConfig,
      states: uploadStates,
    },
    messages,
  );
  const contextImports = useAtomValue(composerContextImportsAtom);
  const sendBlockedReason =
    (queuedEdit?.saving === true ? gt`Saving…` : null) ??
    props.sendBlockedReason ??
    (pendingPastedTextAttachmentCount > 0 ? gt`Attaching pasted text` : null) ??
    attachmentBlockReason;
  // Dictation adds the content and lifts its own lock before the queued send runs.
  const canSendAfterDictation =
    (props.canOperateThread || props.connectionState !== "connected") &&
    !contextImports[composerDraftKey] &&
    props.interactionLocked !== true &&
    queuedEdit?.saving !== true &&
    sendBlockedReason === null &&
    !modelUnavailable;
  const canSend = canSendAfterDictation && hasContent && !isSubmissionLocked;
  const canTapSend = isRecordingDictation
    ? canSendAfterDictation && pendingNativeImageCount === 0 && !voiceInput.sendPending
    : canSend;

  // A pending sheet presentation or focus restore has no composer left to act on.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the pending settings sheet presentation and focus restore on unmount
  useEffect(() => () => disposeSettingsSheetPresentation(), []);

  const onPressPreview = (source: FilePreviewSource) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewVideo(null);
    setPreviewFile(
      (current) =>
        current ?? {
          ...source,
          gallery: filePreviewGallery(source, composerImageGallery(draftAttachments)),
        },
    );
  };

  const closePreview = () => {
    setPreviewFile(null);
    setPreviewVideo(null);
    if (wasExpandedBeforePreviewRef.current) {
      setTimeout(() => {
        if (navigation.isFocused()) inputRef.current?.focus();
      }, 100);
    }
  };

  const onPressVideo = (attachment: DraftComposerFileAttachment, sourceIdentifier: string) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewFile(null);
    setPreviewVideo((current) => current ?? { type: "local", attachment, sourceIdentifier });
  };

  const onEditorFocusChange = props.onEditorFocusChange;
  const handleFocus = () => {
    setIsFocused(true);
    settingsSheetPresentation.onEditorFocusChange(true);
    onEditorFocusChange?.(true);
  };

  const handleBlur = () => {
    setIsFocused(false);
    settingsSheetPresentation.onEditorFocusChange(false);
    onEditorFocusChange?.(false);
  };
  const handleSend = async (followUp?: ActiveTurnComposerAction) => {
    if (isSubmissionLocked || sendBlockedReason !== null) return;
    // Native can accept a paste before the render that disables Send.
    if (nativePasteSubmit.deferSend(followUp)) return;
    if (usageLimitsOffered && isUsageLimitsCommand(draftMessage) && draftAttachments.length === 0) {
      if (openUsageLimits()) onChangeDraftMessage("");
      return;
    }
    const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
    if (inFlightThreadIdsRef.current.has(threadKey)) return;
    inFlightThreadIdsRef.current.add(threadKey);
    const stillOnSourcePage = watchShownPage();
    // A plugin's editor writes each edit to the draft as it happens; only the native editor buffers.
    const flushed =
      pluginCommands.editor !== null ? true : await inputRef.current?.flushPendingInput();
    if (
      !flushed ||
      !ownsActiveDraft() ||
      nativePasteSubmit.deferSend(followUp) ||
      appAtomRegistry.get(composerContextImportsAtom)[composerDraftKey]
    ) {
      inFlightThreadIdsRef.current.delete(threadKey);
      return;
    }
    const draftAtSend = getComposerDraftSnapshot(composerDraftKey);
    if (
      handlesFork &&
      draftAtSend.attachments.length === 0 &&
      draftAtSend.context === undefined &&
      isForkComposerCommand(draftAtSend.text)
    ) {
      inFlightThreadIdsRef.current.delete(threadKey);
      if (!stillOnSourcePage()) return;
      if (!props.onForkLatest) {
        Dialog.alert(messages(FORK_UNAVAILABLE));
        return;
      }
      await props.onForkLatest(() => {
        const draft = getComposerDraftSnapshot(composerDraftKey);
        if (
          !ownsActiveDraft() ||
          nativePasteSubmit.isPending() ||
          appAtomRegistry.get(composerContextImportsAtom)[composerDraftKey] ||
          draft.text !== draftAtSend.text ||
          draft.attachments.length > 0 ||
          draft.context !== undefined
        )
          return false;
        onChangeDraftMessage("");
        return true;
      });
      return;
    }
    // Web's composer runs plugins' intent hooks before a provider turn; a rejection keeps the draft.
    const gate = await pluginCommands.gateSend({
      text: draftAtSend.text,
      dispatchMode: followUp,
      queuedEdit: queuedEdit !== null,
    });
    if (gate.decision === "reject") {
      inFlightThreadIdsRef.current.delete(threadKey);
      Dialog.alert(
        gt`Message not sent`,
        gate.message ?? gt`A plugin could not check this message.`,
      );
      return;
    }
    if (
      !ownsActiveDraft() ||
      !gatedSendStillCurrent({
        draftKeyAtSend: composerDraftKey,
        draftKeyNow: latestComposerDraftKey.current,
        textAtSend: draftAtSend.text,
        textNow: getComposerDraftSnapshot(composerDraftKey).text,
      })
    ) {
      inFlightThreadIdsRef.current.delete(threadKey);
      return;
    }
    // A prepare hook's text goes out as the draft, so a failed send restores what was sent.
    if (gate.text !== draftAtSend.text) onChangeDraftMessage(gate.text);
    const gatedFollowUp = gate.dispatchMode === "auto" ? undefined : gate.dispatchMode;
    // Web reads each plugin record again through its live codec for this send; only the receipts
    // go out, and the draft keeps its own records.
    const preparedContext = await pluginContext.prepareSend(gate.text, draftAtSend.context);
    if (preparedContext === "refused") {
      inFlightThreadIdsRef.current.delete(threadKey);
      Dialog.alert(
        gt`Some context is unavailable`,
        gt`Remove some context from the draft and try again.`,
      );
      return;
    }
    const contextAtSend = JSON.stringify(draftAtSend.context);
    const stillSendable = () => {
      const draft = getComposerDraftSnapshot(composerDraftKey);
      return (
        !nativePasteSubmit.isPending() &&
        draft.text === gate.text &&
        (preparedContext === null ||
          receiptsStillCurrent(contextAtSend, JSON.stringify(draft.context))) &&
        draft.attachments.length === draftAtSend.attachments.length &&
        draft.attachments.every(
          (attachment, index) => attachment.id === draftAtSend.attachments[index]?.id,
        )
      );
    };
    const sent = await settlePromise(() =>
      onSendMessage(gatedFollowUp, stillSendable, preparedContext ?? undefined),
    );
    inFlightThreadIdsRef.current.delete(threadKey);
    if (AsyncResult.isFailure(sent)) {
      console.error("[composer] send failed", squashAtomCommandFailure(sent));
      return;
    }
    if (sent.value === null) return;
    const skillRefresh = skillReloadRefresh({
      prompt: draftAtSend.text,
      environmentId: props.environmentId,
      instanceId: currentModelSelection.instanceId,
      cwd: props.projectCwd,
    });
    if (skillRefresh) void refreshProviders(skillRefresh);
    // Arm after send so preference reads and native Activity startup do not delay tap-frame feedback.
    armAgentAwarenessLiveActivityForLocalWork({
      environmentId: props.environmentId,
      threadTitle: props.selectedThread.title,
      projectTitle: props.environmentLabel ?? "T3 Code",
    });
  };

  const handleDictationSend = (followUp?: ActiveTurnComposerAction) => {
    // Native paste events can precede the render that disables Send.
    if (!canTapSend || nativePasteSubmit.isPending()) return;
    voiceInput.queueSend(nativePasteSubmit.afterDictation(followUp, approvalsToDecline));
  };
  const submitDraft = isRecordingDictation ? handleDictationSend : handleSend;
  // Web's plugin commands, run in the plugin runtime against this draft.
  const legacyPlanMode = useLegacyPlanModeState();
  const threadRef = { environmentId: props.environmentId, threadId: props.selectedThread.id };
  const pluginContext = usePluginContextCodecs({
    environmentId: props.environmentId,
    scope: props.isDraft
      ? null
      : {
          environmentId: props.environmentId,
          projectId: props.selectedThread.projectId,
          threadId: props.selectedThread.id,
        },
    // Web prepares plugin context only for a live thread that waits on nothing from the user.
    threadCurrent: () =>
      props.selectedThread.archivedAt === null &&
      !props.selectedThread.hasPendingApprovals &&
      !props.selectedThread.hasPendingUserInput,
    canEdit: !isEditorLocked,
    // A picked record joins the draft as an inline chip, as web adds it.
    insert: (record) =>
      insertComposerDraftContext(composerDraftKey, {
        text: formatComposerContextReference(record),
        context: { version: 1, records: [record] },
      }),
    draftKey: () => latestComposerDraftKey.current,
  });
  const pluginCommands = usePluginCommands({
    environmentId: props.environmentId,
    scope: {
      environmentId: props.environmentId,
      projectId: props.selectedThread.projectId,
      threadId: props.isDraft ? null : props.selectedThread.id,
    },
    canEdit: !isEditorLocked,
    composer: {
      draftKey: composerDraftKey,
      read: () => {
        const hasThread = !props.isDraft;
        // Web's `threadIdle` and `canOperateThread`: nothing runs or waits on the user.
        const idle =
          hasThread &&
          props.canOperateThread &&
          !props.activeThreadBusy &&
          !redirectsApproval &&
          props.interactionLocked !== true;
        return {
          text: draftMessage,
          attachmentCount: draftAttachments.length,
          canEdit: !isEditorLocked,
          canSubmit: canSend,
          disabledReason: sendBlockedReason,
          isRunning: props.activeThreadBusy,
          interactionMode: props.selectedThread.interactionMode === "plan" ? "plan" : "default",
          // The new-task flow's rule: the legacy plan-mode preference, or a thread already in plan.
          planModeAvailable:
            props.onChooseInteractionMode !== undefined &&
            planModeOffered({
              preference: legacyPlanMode.enabled,
              providerCanPlan: selectedProviderStatus?.showInteractionModeToggle !== false,
              interactionMode: props.selectedThread.interactionMode === "plan" ? "plan" : "default",
            }),
          modelSelection: {
            instanceId: currentModelSelection.instanceId,
            model: currentModelSelection.model,
          },
          // Web's `acceptsComposerExtensionChoice`: a new thread's draft chooses too.
          availableModels: modelOptions.map(({ selection, label }) => ({
            instanceId: selection.instanceId,
            model: selection.model,
            label,
          })),
          canChoose: props.canOperateThread && !isSubmissionLocked,
          hasThread,
          compaction: providerOffersCompaction(selectedProviderStatus)
            ? {
                disabledReason:
                  idle && props.hasCompactableConversation
                    ? null
                    : props.canOperateThread
                      ? gt`Compacting is unavailable right now`
                      : gt`This connection cannot change threads.`,
              }
            : null,
          canStartTurn: idle && !modelUnavailable && props.onSendCommand !== undefined,
          // A new thread starts in this thread's project and checkout, with the composer's model.
          canStartNewThread: idle && !modelUnavailable && project != null,
          proposedPlan: hasThread ? readCommandPlan(threadRef, idle) : null,
        };
      },
      // The page's editor draws this draft with the native caret, chip records and skills.
      editor: () => ({
        selection: composerMenu.selection,
        records: draftContext?.records ?? [],
        skills: composerMenu.skills,
        // Images carry a bounded thumbnail made on the device, never their path or address.
        attachments: hostDraftAttachments(
          draftAttachments.map((attachment) => ({
            type: attachment.type,
            id: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            thumbnail:
              attachment.type === "image" ? (draftThumbnails.get(attachment.id) ?? null) : null,
          })),
        ),
        canInterrupt: props.canStopThread && props.canOperateThread,
        contextActions: hostContextActions(pluginContext.actions),
      }),
      actions: {
        write: (text) => props.onChangeDraftMessage(text),
        removeAttachment: (id) => {
          if (!getComposerDraftSnapshot(composerDraftKey).attachments.some((a) => a.id === id)) {
            return false;
          }
          props.onRemoveDraftImage(id);
          return true;
        },
        interrupt: () => {
          if (!props.canStopThread || !props.canOperateThread) return false;
          props.onStopThread();
          return true;
        },
        // The native thread settings sheet, which holds the model picker, as the model control opens.
        // False while the sheet is already opening or showing, so a page cannot stack it.
        openModelPicker: () => settingsSheetPresentation.open(),
        // The codec's own native pick, as its item in the attachment menu runs it.
        runContextAction: (codecId) => pluginContext.runAction(codecId),
        // The page's caret drives the native `/` and `@` menus and voice input, as typing here does.
        select: (range) => {
          rememberComposerDraftSelection(
            composerDraftKey,
            getComposerDraftSnapshot(composerDraftKey).text,
            range,
          );
          composerMenu.onSelectionChange(range);
          return true;
        },
        submit: () => {
          if (!canSend) return false;
          void handleSend();
          return true;
        },
        // A composer that cannot change mode here says so; the host still checks plan mode first.
        chooseMode: (mode: ProviderInteractionMode) => {
          if (!props.onChooseInteractionMode) return false;
          props.onChooseInteractionMode(mode);
          return true;
        },
        chooseModel: (choice) => {
          const option = modelOptions.find(
            ({ selection }) =>
              selection.instanceId === choice.instanceId && selection.model === choice.model,
          );
          if (option === undefined) return false;
          if (props.onChooseModelKey) {
            props.onChooseModelKey(option.key);
            return true;
          }
          selectThreadModel(
            {
              environmentId: props.environmentId,
              threadId: props.selectedThread.id,
              draftKey: composerDraftKey,
            },
            option.selection,
            workspaceConfig?.providers ?? [],
            messages,
          );
          return true;
        },
        // Web's `onCompactContext`: `/compact` on its own, as the provider's command.
        compact: () => {
          if (!props.onSendCommand) return false;
          void props.onSendCommand("/compact");
          return true;
        },
        startTurn: async (turn) => {
          if (!props.onSendCommand) return false;
          // A plain turn queues like `/goal` commands do; a plan or a new thread starts through
          // the server commands web uses for them.
          if (turn.implementsPlanId === null && turn.newThreadTitle === null) {
            const sent = await props.onSendCommand(
              turn.text,
              turn.interactionMode === null ? undefined : { interactionMode: turn.interactionMode },
            );
            return sent != null;
          }
          const threadId = await startCommandTurn({
            ref: threadRef,
            turn,
            modelSelection: currentModelSelection,
            runtimeMode: props.selectedThread.runtimeMode,
          });
          if (threadId === null) return false;
          if (turn.newThreadTitle !== null) {
            const destination = { environmentId: props.environmentId, threadId };
            await waitForThreadShell(destination);
            navigation.dispatch(StackActions.push("Thread", destination));
          }
          return true;
        },
      },
    },
  });
  // Read by the page editor above; only made while a plugin page draws this draft.
  const draftThumbnails = useDraftThumbnails(
    composerDraftKey,
    draftAttachments.filter((attachment) => attachment.type === "image"),
    pluginCommands.wantsThumbnails,
  );

  const currentModelOption =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === currentModelSelection.instanceId &&
        option.selection.model === currentModelSelection.model,
    ) ?? null;
  const openSettings = () => {
    settingsSheetPresentation.open();
  };

  useFocusEffect(() => {
    if (!settingsRoutePresentedRef.current) {
      return;
    }

    settingsRoutePresentedRef.current = false;
    settingsSheetPresentation.onDismissed();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the native stack's finishTransitioning event to restore the keyboard after a sheet dismisses
  useEffect(
    () =>
      // The native-stack patch exposes UIKit dismissal completion; restore the keyboard then.
      (navigation as unknown as NavigationWithFinishTransitioning).addListener(
        "finishTransitioning",
        settingsSheetPresentation.onStackTransitionsFinished,
      ),
    [navigation, settingsSheetPresentation.onStackTransitionsFinished],
  );

  // Removable attachments: inside the card, or above the focused one-row composer.
  const editingAttachments = hasEditingAttachments ? (
    <>
      {queuedEdit !== null && queuedEditAttachments.length > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerQueuedEditAttachments
            environmentId={props.environmentId}
            attachments={queuedEditAttachments}
            disabled={isEditorLocked}
            onRemove={queuedEdit.onRemoveExistingAttachment}
          />
        </Animated.View>
      ) : null}
      {stripAttachments.length > 0 || pendingNativeImageCount > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={stripAttachments}
            pendingImageCount={pendingNativeImageCount}
            onRemove={isEditorLocked ? () => undefined : props.onRemoveDraftImage}
            onPressPreview={isEditorLocked ? undefined : onPressPreview}
            onPressVideo={isEditorLocked ? undefined : onPressVideo}
            onPressDocument={
              isEditorLocked
                ? undefined
                : (attachment) =>
                    openDraftDocument({
                      attachmentId: attachment.id,
                      name: attachment.name,
                      mimeType: attachment.mimeType,
                      sizeBytes: attachment.sizeBytes,
                    })
            }
          />
        </Animated.View>
      ) : null}
    </>
  ) : null;

  const modelControl = (
    // Only the expanded label can truncate; shrinking the icon-only control clips the icon.
    <View className={compactEditor.isExpanded ? "min-w-0 shrink" : "shrink-0"}>
      <ComposerModelControl
        size={usesLargeControls ? "large" : "regular"}
        modelOption={currentModelOption}
        selection={currentModelSelection}
        provider={selectedProviderStatus?.driver}
        reportedSelection={props.reportedModelSelection}
        prompt={draftMessage}
        surfaceColor={composerPanel}
        iconOnly={!compactEditor.isExpanded}
        onPress={openSettings}
      />
    </View>
  );

  const compactBeforeSend =
    props.compactBeforeSend && !showResumeAction && queuedEdit === null
      ? props.compactBeforeSend
      : null;
  const compactTokens = compactBeforeSend ? formatTokens(compactBeforeSend.tokens) : null;
  const compactControl =
    compactBeforeSend && compactTokens !== null ? (
      <ComposerInlineControl
        size={usesLargeControls ? "large" : "regular"}
        icon="arrow.down.right.and.arrow.up.left"
        label={compactTokens}
        selected={!compactBeforeSend.keepFullHistory}
        showChevron={false}
        disabled={!props.canOperateThread}
        accessibilityLabel={
          compactBeforeSend.keepFullHistory
            ? gt`Next send keeps all ${{ tokens: compactTokens }} tokens of history`
            : gt`Next send compacts ${{ tokens: compactTokens }} tokens of history first`
        }
        accessibilityHint={
          compactBeforeSend.keepFullHistory ? gt`Compacts first` : gt`Keeps the full history`
        }
        onPress={compactBeforeSend.toggleKeepFullHistory}
      />
    ) : null;

  const leavePlanMode = props.onUpdateInteractionMode;
  const planControl =
    leavePlanMode && props.selectedThread.interactionMode === "plan" && queuedEdit === null ? (
      <ComposerInlineControl
        size={usesLargeControls ? "large" : "regular"}
        label={gt`Plan`}
        selected
        showChevron={false}
        suffix={
          <SymbolView
            name="xmark"
            size={10}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        }
        disabled={isEditorLocked}
        accessibilityLabel={gt`Plan mode is on`}
        accessibilityHint={gt`Turns off plan mode`}
        onPress={() => leavePlanMode("default")}
      />
    ) : null;

  return (
    <Animated.View
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      className="px-[12px]"
      style={{
        paddingTop: 6,
        paddingBottom: (props.bottomInset ?? 0) + THREAD_COMPOSER_BOTTOM_GUTTER,
        backgroundColor:
          Platform.OS === "android" ? themeColorWithAlpha(composerPanel, 1) : undefined,
      }}
    >
      {/* Use a plain View: Reanimated Animated.View drops experimental_backgroundImage on Android. */}
      <View
        className={
          Platform.OS === "android"
            ? "hidden"
            : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
        }
        pointerEvents="none"
      />
      <Animated.View
        className="relative w-full self-center"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {pluginCommands.runner}
        {pluginContext.runner}
        {pluginCommands.toolbar}
        {props.draftControls}
        {showsCommandMenu || showDictationLevel ? (
          <ComposerPopoverAnchor passthrough={!showsCommandMenu}>
            <Animated.View
              className="gap-2"
              style={showsCommandMenu ? props.commandMenuStyle : undefined}
            >
              {showsCommandMenu && composerMenu.trigger ? (
                <ComposerCommandPopover
                  items={composerMenu.items}
                  triggerKind={composerMenu.trigger.kind}
                  isLoading={composerMenu.isLoading}
                  error={composerMenu.error}
                  onSelect={async (item) => {
                    if (
                      !showDictationLevel &&
                      voiceInput.dictationEdit.idFor(draftMessage) === undefined
                    ) {
                      composerMenu.onSelect(item);
                      return;
                    }
                    const generation = readResetGeneration();
                    const stillOnSourcePage = watchShownPage();
                    const flushed = await inputRef.current?.flushPendingInput();
                    if (
                      !flushed ||
                      !stillOnSourcePage() ||
                      !inputRef.current ||
                      !ownsActiveDraft() ||
                      !voiceInput.canApplySuggestion() ||
                      inFlightThreadIdsRef.current.has(composerOwnerKey) ||
                      generation !== readResetGeneration()
                    )
                      return;
                    composerMenu.onSelect(item, captureComposerDraftInsertion(composerDraftKey));
                  }}
                />
              ) : null}
              {showDictationLevel ? (
                <ComposerDictationLevelPill audioLevels={voiceInput.audioLevels} />
              ) : null}
            </Animated.View>
          </ComposerPopoverAnchor>
        ) : null}

        {selectedProviderStatus?.compatibilityAdvisory?.message &&
        (selectedProviderStatus.compatibilityAdvisory.status === "unsupported" ||
          selectedProviderStatus.compatibilityAdvisory.status === "broken") ? (
          <Text
            accessibilityRole={
              selectedProviderStatus.compatibilityAdvisory.status === "broken" ? "alert" : undefined
            }
            accessibilityLiveRegion={
              selectedProviderStatus.compatibilityAdvisory.status === "broken"
                ? "assertive"
                : "polite"
            }
            className={
              selectedProviderStatus.compatibilityAdvisory.status === "broken"
                ? "bg-danger px-3 py-2 text-xs text-danger-foreground"
                : "px-3 py-2 text-xs text-foreground"
            }
          >
            {selectedProviderStatus.compatibilityAdvisory.message}
          </Text>
        ) : null}
        {/* The menu owns the popover. Let silence wait, but keep other errors dismissible. */}
        {dictationError && !showsCommandMenu ? (
          <ComposerPopoverAnchor passthrough={voiceInput.state.errorCode === "no-speech"}>
            {dictationError}
          </ComposerPopoverAnchor>
        ) : null}
        {modelUnavailable ? (
          <Button
            label={gt`Model unavailable. Open model settings.`}
            tone="text"
            onPress={openSettings}
          />
        ) : null}

        {pluginCommands.composer ?? (
          <ComposerSurface
            animateLayout={false}
            style={{
              borderRadius: usesLargeControls ? 31 : 27,
              borderCurve: "circular",
              overflow: "hidden",
              paddingVertical: surfacePaddingVertical,
            }}
          >
            {showsCommandMenu ? dictationError : null}
            {showAttachmentStrip ? editingAttachments : null}
            {attachmentBlockReason !== null ? (
              <View className="flex-row items-center gap-1.5 px-4 py-1.5">
                <SymbolView
                  name="exclamationmark.triangle"
                  size={13}
                  tintColorClassName="accent-warning-foreground"
                  type="monochrome"
                />
                <Text
                  accessibilityRole="alert"
                  className="min-w-0 flex-1 text-xs text-warning-foreground"
                >
                  {attachmentBlockReason}
                </Text>
              </View>
            ) : null}
            <View
              onLayout={(event) => {
                compactEditor.onRowLayout(event);
                setCompactRowWidth(event.nativeEvent.layout.width);
              }}
            >
              <View className="flex-row items-end">
                <ComposerAttachmentButton
                  size={usesLargeControls ? "large" : "regular"}
                  disabled={isEditorLocked}
                  pluginActions={[
                    ...pluginActions,
                    ...pluginCommands.items,
                    ...pluginContext.items,
                  ]}
                  supportsFiles={
                    props.serverConfig?.environment.capabilities.fileAttachments !== undefined
                  }
                  onPickMedia={props.onPickDraftMedia}
                  onPickFiles={props.onPickDraftFiles}
                  {...(canAddSecret
                    ? {
                        onAddSecret: () =>
                          openAddSecret(captureComposerDraftInsertion(composerDraftKey)),
                      }
                    : {})}
                />
                {addingSecret ? (
                  <ComposerAddSecretSheet
                    environmentId={props.environmentId}
                    threadId={props.selectedThread.id}
                    draftKey={composerDraftKey}
                    takenNames={addingSecret.takenNames}
                    onAdded={insertSecretReference}
                    onClose={() => setAddingSecret(null)}
                  />
                ) : null}
                <Animated.View
                  ref={rowRef}
                  className="min-w-0 flex-1"
                  onLayout={compactEditor.onEditorLayout}
                  style={[
                    {
                      minWidth:
                        compactEditor.isExpanded ||
                        stripAttachments.length > 0 ||
                        compactControl !== null ||
                        planControl !== null
                          ? 0
                          : INLINE_EDITOR_MIN_WIDTH,
                    },
                    compactEditor.containerStyle,
                    compactEditor.isExpanded ? { flex: 0, width: 0 } : undefined,
                  ]}
                ></Animated.View>
                {/* TalkBack orders siblings by position; outside this row the editor reads after Send. */}
                <Animated.View style={compactEditor.editorStyle}>
                  {pluginCommands.editor ?? (
                    <ComposerEditor
                      hidden={props.hidden}
                      draftKey={composerDraftKey}
                      environmentId={props.environmentId}
                      threadRef={
                        props.isDraft
                          ? null
                          : scopeThreadRef(props.environmentId, props.selectedThread.id)
                      }
                      onOpenMention={(path) => {
                        Keyboard.dismiss();
                        if (props.isDraft) {
                          navigation.navigate("NewTaskFile", {
                            environmentId: String(props.environmentId),
                            cwd: props.projectCwd ?? undefined,
                            path: fileRoutePathSegments(path),
                          });
                        } else {
                          navigation.navigate("ThreadFile", {
                            environmentId: String(props.environmentId),
                            threadId: String(props.selectedThread.id),
                            path: fileRoutePathSegments(path),
                          });
                        }
                      }}
                      onOpenAttachment={openDraftDocument}
                      chipsInert={!isExpanded}
                      onInertChipPress={() => inputRef.current?.focus()}
                      ref={inputRef}
                      multiline
                      value={draftMessage}
                      // The save uses a draft snapshot; further typing would be discarded on success.
                      readOnly={isEditorLocked}
                      onContextPasteStart={nativePasteSubmit.beginContextPaste}
                      acceptPendingContextPaste={voiceInput.sendPending && !composerLocked}
                      skills={composerMenu.skills}
                      selection={composerMenu.selection}
                      dictationEdit={voiceInput.dictationEdit}
                      onChangeText={(text) => {
                        perfProbe?.key();
                        // Native readOnly blocks new input. Events already accepted before a queued send still belong to this draft.
                        if (composerLocked || !ownsActiveDraft()) return;
                        // Keep the space the user started typing in, even when the first edit fits inline.
                        if (draftMessage.length === 0) {
                          setReplacedSuggestion(
                            offeredPromptSuggestion !== null && compactEditor.isExpanded
                              ? {
                                  runId: props.promptSuggestion?.runId,
                                  height: compactEditor.contentHeight,
                                  rowWidth: compactRowWidth,
                                }
                              : null,
                          );
                        }

                        // Mobile has no Tab key; a leading space has no other use in an empty draft.
                        if (
                          offeredPromptSuggestion !== null &&
                          (text === " " || text === "\u3000")
                        ) {
                          props.onChangeDraftMessage(offeredPromptSuggestion);
                          // The typed space's caret is reported next and would be paired with the suggestion.
                          acceptedSuggestionRef.current = offeredPromptSuggestion;
                          return;
                        }
                        const previous = getComposerDraftSnapshot(composerDraftKey).text;
                        props.onChangeDraftMessage(text);
                        // The native editor drops an edit made inside its own change event.
                        requestAnimationFrame(() => offerToSecurePastedKeys(previous, text));
                      }}
                      onSelectionChange={(selection) => {
                        const accepted = acceptedSuggestionRef.current;
                        acceptedSuggestionRef.current = null;
                        if (accepted === null) {
                          composerMenu.onSelectionChange(selection);
                          return;
                        }
                        const caret = { start: accepted.length, end: accepted.length };
                        rememberComposerDraftSelection(composerDraftKey, accepted, caret);
                        composerMenu.onSelectionChange(caret);
                      }}
                      onPasteImages={(uris) => {
                        if (isEditorLocked) return;
                        void nativePasteSubmit.pasteImages(uris);
                      }}
                      onPasteImagesPending={nativePasteSubmit.imagesPending}
                      onPasteText={(paste) => {
                        if (composerLocked || !ownsActiveDraft()) return;
                        const insertPaste = () => {
                          const insertion = replaceTextSelection({
                            value: paste.value,
                            selection: paste.selection,
                            text: paste.text,
                          });
                          const selection = { start: insertion.cursor, end: insertion.cursor };
                          props.onChangeDraftMessage(insertion.value);
                          composerMenu.onSelectionChange(selection);
                        };
                        const capabilities = props.serverConfig?.environment.capabilities;
                        const advertisedMax = capabilities?.fileAttachments?.maxUploadBytes;
                        const maxBytes =
                          advertisedMax === undefined
                            ? null
                            : clampFileAttachmentUploadBytes(advertisedMax);
                        const wouldExceedInputLimit =
                          paste.value.length -
                            Math.max(0, paste.selection.end - paste.selection.start) +
                            paste.text.length >
                          PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
                        const retained = getComposerDraftAfterSelection(composerDraftKey, {
                          text: paste.value,
                          ...paste.selection,
                        });
                        const keptCount =
                          queuedEdit === null
                            ? 0
                            : keptQueuedEditAttachments(queuedEdit.edit, retained.context).length;
                        const canAttach =
                          maxBytes !== null &&
                          retained.attachments.length + keptCount <
                            PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
                          new TextEncoder().encode(paste.text).byteLength <= maxBytes;
                        if (
                          pastedTextDisposition({
                            text: paste.text,
                            wouldExceedInputLimit,
                            canAttach: true,
                          }) === "attachment"
                        ) {
                          if (!canAttach && !wouldExceedInputLimit) {
                            insertPaste();
                            return;
                          }
                          const finish = nativePasteSubmit.beginTextPaste();
                          if (canAttach) {
                            void props.onNativePasteText(paste).then(finish, () => finish(false));
                          } else {
                            finish(false);
                            Dialog.alert(
                              gt`Pasted text is too large for this message`,
                              gt`Remove some text or an attachment, then paste again.`,
                            );
                          }
                          return;
                        }
                        insertPaste();
                      }}
                      placeholder={editorPlaceholder}
                      placeholderHint={editorPlaceholderHint}
                      onFocus={handleFocus}
                      onBlur={handleBlur}
                      onSubmit={(alternate) =>
                        void submitDraft(
                          alternate && sendPresentation.alternate !== null
                            ? sendPresentation.alternate
                            : undefined,
                        )
                      }
                      submitTitle={sendPresentation.label}
                      alternateSubmitTitle={
                        sendPresentation.alternate === null
                          ? sendPresentation.label
                          : messages(FOLLOW_UP_ACTION_LABEL[sendPresentation.alternate])
                      }
                      {...compactEditor.editorProps}
                      textStyle={{
                        ...bodyText,
                        color: foregroundColor,
                      }}
                    />
                  )}
                </Animated.View>
                {!showAttachmentStrip && stripAttachments.length > 0 ? (
                  <View className="h-[44px] shrink-0 flex-row items-center gap-1 pl-1">
                    {stripAttachments.slice(0, compactAttachmentLimit).map((attachment) => (
                      <ComposerAttachmentThumbnail
                        environmentId={props.environmentId}
                        key={attachment.id}
                        attachment={attachment}
                        size={30}
                        borderRadius={8}
                        compact
                        onPressPreview={isEditorLocked ? undefined : onPressPreview}
                        onPressVideo={isEditorLocked ? undefined : onPressVideo}
                      />
                    ))}
                    {stripAttachments.length > compactAttachmentLimit ? (
                      <View className="size-[30px] items-center justify-center rounded-lg bg-subtle-strong">
                        <Text className="text-foreground-muted text-2xs font-t3-bold">
                          +{stripAttachments.length - compactAttachmentLimit}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                ) : null}
                <View
                  className="min-w-0 shrink flex-row items-center"
                  style={
                    compactEditor.isExpanded ? { flex: 1, justifyContent: "flex-end" } : undefined
                  }
                >
                  <Animated.View
                    key={compactEditor.isExpanded ? "expanded" : "compact"}
                    className="min-w-0 shrink flex-row items-center"
                    entering={compactEditor.toolbarControlsEntering}
                  >
                    {planControl}
                    {compactControl}
                    {modelControl}
                    {!props.isDraft &&
                    queuedEdit === null &&
                    composerDraftKey === composerOwnerKey ? (
                      <NativeComposerPages
                        scope={{
                          environmentId: props.environmentId,
                          projectId: props.selectedThread.projectId,
                          threadId: props.selectedThread.id,
                        }}
                        size={usesLargeControls ? "large" : "regular"}
                        compact={!compactEditor.isExpanded}
                        disabled={isSubmissionLocked}
                      />
                    ) : null}
                  </Animated.View>
                  <ComposerDictationButton
                    size={usesLargeControls ? "large" : "regular"}
                    state={voiceInput.state}
                    statusLabel={voicePresentation.statusLabel}
                    rawAudio={acceptsAudio && rawAudioEnabled === true}
                    isAvailable={voiceInput.isAvailable}
                    disabled={isSubmissionLocked}
                    onStart={startVoiceInput}
                    onStop={voiceInput.stop}
                    onCancel={voiceInput.cancel}
                  />
                  {showStopAction && !dictationOwnsSend ? (
                    <ComposerActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={gt`Stop agent`}
                      icon="stop.fill"
                      variant="danger"
                      disabled={!props.canOperateThread}
                      onPress={props.onStopThread}
                    />
                  ) : showResumeAction && !dictationOwnsSend ? (
                    <ComposerActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={gt`Resume thread`}
                      icon="play"
                      disabled={!props.canOperateThread || resumingQueue}
                      onPress={() => void handleResumeQueue()}
                    />
                  ) : (
                    <SendActionButton
                      size={usesLargeControls ? "large" : "regular"}
                      accessibilityLabel={sendBlockedReason ?? sendLabel}
                      presentation={sendPresentation}
                      disabled={!canTapSend}
                      onSend={submitDraft}
                    />
                  )}
                </View>
              </View>
            </View>
          </ComposerSurface>
        )}

        {props.connectionState === "connected" && operateDenied ? (
          <Text className="pt-2 text-xs text-foreground-muted">
            <T>This connection cannot control this task. You can still edit your draft.</T>
          </Text>
        ) : null}
      </Animated.View>

      <VideoPreviewModal source={previewVideo} onRequestClose={closePreview} />
      <FilePreviewModal source={previewFile} onRequestClose={closePreview} />
    </Animated.View>
  );
};
