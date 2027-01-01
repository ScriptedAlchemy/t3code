import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { ComposerSurfaceMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerExtensionSurface,
  ComposerLayoutSurface,
  useComposerController,
  type ComposerController,
  type ComposerHostParts,
} from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useGT } from "gt-react";
import { BookOpenIcon, ChevronDownIcon } from "lucide-react";
import { use, useState } from "react";

import { ComposerQueuedAttachmentRow } from "../components/chat/ComposerAttachmentStrip";
import { ComposerExtensionActionButton } from "../components/chat/ComposerExtensionSurface";
import { ComposerControl, ComposerControlIcon } from "../components/chat/ComposerControl";
import { ComposerFooterPrimaryActions } from "../components/chat/ComposerFooterControls";
import { admittedComposerParts, type RegistryPart } from "./composerPartViews";
import { HostComposerEditor, HostEditorCapabilitiesContext } from "./HostComposerEditor";

type Bridge = Pick<PluginRuntimeClient, "request">;

/**
 * The whole native composer on the page, for the decorators, replacement or layout that wrap
 * it: web's own composer parts over the native draft. Each part acts through the native
 * composer, which keeps the draft, its attachments and the send; the page holds no draft.
 */
export function HostComposition(props: {
  readonly registry: ComposerUiRegistry;
  readonly mount: ComposerSurfaceMount;
  readonly controller: ComposerController;
  readonly locale: string;
  readonly bridge: Bridge;
}) {
  const { mount, controller, locale } = props;
  // One view per nested surface, made once, so each subscribes to the registry only once.
  const [views] = useState(() => {
    const view = (parts: ReadonlyArray<RegistryPart>) =>
      admittedComposerParts(props.registry, mount.admitted, parts);
    return {
      editor: view(["editor"]),
      toolbar: view(["toolbar"]),
      wrappers: view(["decorators", "replacement"]),
      layout: view(["layout"]),
    };
  });
  const parts: ComposerHostParts = {
    editor: (
      <ComposerExtensionSurface
        registry={views.editor}
        controller={controller}
        surface="editor"
        ActionButton={ComposerExtensionActionButton}
        locale={locale}
      >
        <HostComposerEditor />
      </ComposerExtensionSurface>
    ),
    attachments: (
      <HostAttachments environmentId={mount.scope.environmentId} bridge={props.bridge} />
    ),
    // Web's context items are the draft's plugin context with its availability, read through
    // web's session; on the page the draft's records draw as the editor's inline chips instead.
    "context-items": null,
    // As web's toolbar: the context codecs' actions, then the plugins' toolbar contributions.
    toolbar: (
      <>
        <HostContextActions bridge={props.bridge} />
        <ComposerExtensionSurface
          registry={views.toolbar}
          controller={controller}
          ActionButton={ComposerExtensionActionButton}
          locale={locale}
        />
      </>
    ),
    "model-controls": <HostModelControls bridge={props.bridge} />,
    "submit-controls": <HostSubmitControls bridge={props.bridge} />,
    footer: null,
  };
  return (
    <ComposerExtensionSurface
      registry={views.wrappers}
      controller={controller}
      ActionButton={ComposerExtensionActionButton}
      locale={locale}
    >
      <ComposerLayoutSurface
        registry={views.layout}
        controller={controller}
        parts={parts}
        ActionButton={ComposerExtensionActionButton}
        locale={locale}
      >
        <div className="flex flex-col gap-2 p-2">
          {parts.attachments}
          {parts.editor}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              {parts["model-controls"]}
              {parts.toolbar}
            </div>
            {parts["submit-controls"]}
          </div>
        </div>
      </ComposerLayoutSurface>
    </ComposerExtensionSurface>
  );
}

/** Web's attachment row over the native draft's attachments, with the host's thumbnails. */
function HostAttachments(props: { readonly environmentId: string; readonly bridge: Bridge }) {
  const host = use(HostEditorCapabilitiesContext);
  const attachments = host?.state.attachments ?? [];
  if (attachments.length === 0) return null;
  return (
    <ComposerQueuedAttachmentRow
      environmentId={props.environmentId as EnvironmentId}
      attachments={attachments.map(({ attachment, thumbnail }) => ({
        attachment: attachment as ChatAttachment,
        url: thumbnail,
      }))}
      // Opening a file belongs to the native client, which holds its bytes.
      onOpen={() => {}}
      onRemove={(attachmentId) =>
        void props.bridge.request("composer.removeAttachment", { attachmentId })
      }
    />
  );
}

/**
 * The native composer's context codec actions, each as web's composer shows a codec's action:
 * only while the draft can be edited and nothing runs. Running one opens the native client's own
 * pick, which inserts into this draft only while it is still the one shown and editable; the page
 * never sees a codec's choices.
 */
function HostContextActions(props: { readonly bridge: Bridge }) {
  const host = use(HostEditorCapabilitiesContext);
  const { snapshot } = useComposerController();
  const actions = host?.state.contextActions ?? [];
  if (actions.length === 0 || !snapshot.canEdit || snapshot.isRunning) return null;
  return actions.map(({ codecId, label }) => (
    <ComposerControl
      key={codecId}
      aria-label={label}
      title={label}
      onClick={() => void props.bridge.request("composer.runContextAction", { codecId })}
    >
      <BookOpenIcon />
    </ComposerControl>
  ));
}

/**
 * The draft's model, as web's composer control shows it. Choosing one opens the native
 * composer's own model picker, which holds the providers; the page sees only model names.
 */
function HostModelControls(props: { readonly bridge: Bridge }) {
  const gt = useGT();
  const { snapshot } = useComposerController();
  const selection = snapshot.modelSelection;
  const label =
    (selection &&
      snapshot.availableModels.find(
        (model) => model.instanceId === selection.instanceId && model.model === selection.model,
      )?.label) ||
    gt`Choose model`;
  return (
    <ComposerControl
      aria-label={label}
      title={label}
      disabled={!snapshot.canEdit}
      onClick={() => void props.bridge.request("composer.openModelPicker", {})}
    >
      <span className="min-w-0 truncate">{label}</span>
      <ComposerControlIcon icon={ChevronDownIcon} />
    </ComposerControl>
  );
}

/** Web's send and stop controls, acting through the native composer's own send and Stop. */
function HostSubmitControls(props: { readonly bridge: Bridge }) {
  const host = use(HostEditorCapabilitiesContext);
  const { snapshot, actions } = useComposerController();
  return (
    <ComposerFooterPrimaryActions
      compact={false}
      canOperateThread={snapshot.canEdit}
      isPreparingWorktree={false}
      pendingAction={null}
      isRunning={snapshot.isRunning}
      canInterrupt={host?.state.canInterrupt ?? false}
      runId={null}
      followUpBehavior="queue"
      canSteer={false}
      alternateShortcutLabel={null}
      isSendBusy={false}
      sendDisabledReason={snapshot.canSubmit ? null : snapshot.disabledReason}
      isEnvironmentUnavailable={false}
      hasSendableContent={snapshot.text.trim() !== "" || snapshot.attachmentCount > 0}
      canResume={false}
      isEditingQueuedMessage={false}
      onSubmitMessage={() => void actions.requestSubmit()}
      onResume={() => {}}
      onPreviousPendingQuestion={() => {}}
      onInterrupt={() => void props.bridge.request("composer.interrupt", {})}
      stopRef={null}
      compactBeforeSendTokens={null}
      hideCompactToggle
      keepFullHistory={false}
      onToggleKeepFullHistory={() => {}}
    />
  );
}
