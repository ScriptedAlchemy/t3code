import { mergeProps } from "@base-ui/react/merge-props";
import {
  type ExtensionContextRecord,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import type { UiUnavailableReason } from "@t3tools/plugin-api/ui-registry";
import {
  ComposerExtensionSurface as PublicComposerExtensionSurface,
  createComposerController,
  UiCommandProvider,
  ComposerControllerProvider,
  ComposerLayoutSurface,
  type ComposerController,
  type ComposerHostParts,
  type ComposerActionButtonProps,
  type ComposerSnapshot,
  type ComposerSubmitOptions,
  type ComposerModelChoice,
} from "@t3tools/plugin-api/ui";
import { msg, useMessages } from "gt-react";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { MessageResolver } from "~/i18n/messages";

import { useComposerUiCommands } from "../../federation/uiCommands";
import { getUiComposition } from "../../federation/uiComposition";
import { HostFeatureClientProvider } from "../../federation/featureClient";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ComposerControl } from "./ComposerControl";

export type ComposerExtensionOrigin = Pick<ComposerSnapshot, "environmentId" | "draftKey"> & {
  readonly expectedRevision?: number;
};

type ComposerExtensionEdit = (
  origin: ComposerExtensionOrigin,
  text: string,
  mode: "append" | "replace",
) => boolean;

type ComposerExtensionSubmit = (
  origin: ComposerExtensionOrigin,
  mode?: ComposerSubmitOptions["dispatchMode"],
) => boolean;
type ComposerExtensionCancel = (origin: ComposerExtensionOrigin) => boolean;
type ComposerExtensionRuntimeMode = (origin: ComposerExtensionOrigin, mode: RuntimeMode) => boolean;
type ComposerExtensionInteractionMode = (
  origin: ComposerExtensionOrigin,
  mode: ProviderInteractionMode,
) => boolean;
type ComposerExtensionModelSelection = (
  origin: ComposerExtensionOrigin,
  choice: ComposerModelChoice,
) => boolean;
type ComposerExtensionContextEdit = (
  origin: ComposerExtensionOrigin,
  change: { readonly add: ExtensionContextRecord } | { readonly remove: string },
) => boolean;

export function useComposerExtensionSnapshot(input: Omit<ComposerSnapshot, "revision">) {
  const [snapshot, setSnapshot] = useState<ComposerSnapshot>(() =>
    Object.freeze({ ...input, revision: 0 }),
  );
  if (
    snapshot.environmentId !== input.environmentId ||
    snapshot.projectId !== input.projectId ||
    snapshot.threadId !== input.threadId ||
    snapshot.draftKey !== input.draftKey ||
    snapshot.text !== input.text ||
    snapshot.attachmentCount !== input.attachmentCount ||
    snapshot.canEdit !== input.canEdit ||
    snapshot.canSubmit !== input.canSubmit ||
    snapshot.disabledReason !== input.disabledReason ||
    snapshot.isRunning !== input.isRunning ||
    snapshot.canCancel !== input.canCancel ||
    snapshot.runId !== input.runId ||
    snapshot.runtimeMode !== input.runtimeMode ||
    snapshot.availableRuntimeModes?.join() !== input.availableRuntimeModes?.join() ||
    snapshot.interactionMode !== input.interactionMode ||
    snapshot.availableInteractionModes?.join() !== input.availableInteractionModes?.join() ||
    JSON.stringify(snapshot.modelSelection) !== JSON.stringify(input.modelSelection) ||
    JSON.stringify(snapshot.availableModels) !== JSON.stringify(input.availableModels) ||
    snapshot.extensionContexts !== input.extensionContexts
  ) {
    const next = Object.freeze({
      ...input,
      revision:
        snapshot.environmentId === input.environmentId && snapshot.draftKey === input.draftKey
          ? snapshot.revision + 1
          : 0,
    });
    setSnapshot(next);
    return next;
  }
  return snapshot;
}

function createHostComposerController(
  snapshot: ComposerSnapshot,
  edit: ComposerExtensionEdit,
  submit: ComposerExtensionSubmit,
  editContext?: ComposerExtensionContextEdit,
  cancel?: ComposerExtensionCancel,
  runtimeMode?: ComposerExtensionRuntimeMode,
  interactionMode?: ComposerExtensionInteractionMode,
  modelSelection?: ComposerExtensionModelSelection,
) {
  const origin = Object.freeze({
    environmentId: snapshot.environmentId,
    draftKey: snapshot.draftKey,
  });
  const owner = createComposerController(snapshot, {
    appendText: (text) => edit(actionOrigin(), text, "append"),
    replaceText: (text) => edit(actionOrigin(), text, "replace"),
    requestSubmit: (options) => submit(actionOrigin(), options?.dispatchMode),
    requestCancel: () => cancel?.(actionOrigin()) ?? false,
    requestRuntimeMode: (mode) => runtimeMode?.(actionOrigin(), mode) ?? false,
    requestInteractionMode: (mode) => interactionMode?.(actionOrigin(), mode) ?? false,
    requestModelSelection: (choice) => modelSelection?.(actionOrigin(), choice) ?? false,
    addContext: (record) => editContext?.(actionOrigin(), { add: record }) ?? false,
    removeContext: (contextId) => editContext?.(actionOrigin(), { remove: contextId }) ?? false,
  });
  const actionOrigin = () => ({
    ...origin,
    expectedRevision: owner.controller.getSnapshot().revision,
  });
  return owner;
}

function ComposerExtensionActionButton(props: ComposerActionButtonProps) {
  const isMobileViewport = useMediaQuery("max-sm");
  return (
    <ComposerControl
      {...mergeProps<"button">(
        {
          onPointerDown: (event) => {
            // Disabling a pending action must not blur the editor and collapse its mobile footer.
            if (isMobileViewport && !event.defaultPrevented) event.preventDefault();
          },
        },
        props,
      )}
    />
  );
}

function reportComposerExtensionError(error: unknown, contributionId: string) {
  console.error("A composer extension failed to render.", { contributionId, error });
}

// One complete sentence per reason; the plugin id is a variable so nothing is composed from fragments.
const unavailableReasonCopy: Record<
  UiUnavailableReason,
  (plugin: string) => Parameters<MessageResolver>[0]
> = {
  "definition-unavailable": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because its plugin release could not be loaded.`,
  "dependency-cycle": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because its services depend on each other in a cycle.`,
  "ambiguous-service": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because more than one plugin provides a service it needs.`,
  "missing-service": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because no loaded plugin provides a service it needs.`,
  "unavailable-provider": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because a plugin providing a service it needs is unavailable.`,
  "acquisition-failed": (plugin) =>
    msg`The ${{ plugin }} extension is unavailable because a service it needs failed to start.`,
};

/**
 * Names every extension that is withheld because its declared web services could not be resolved.
 * The rest of the composer keeps working; this only explains what is missing.
 */
function UnavailableExtensionsNotice() {
  const m = useMessages();
  const registry = getUiComposition();
  const snapshot = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const withheld = snapshot.diagnostics.filter(
    (diagnostic) => diagnostic.unavailable !== undefined,
  );
  if (withheld.length === 0) return null;
  return (
    <p data-testid="unavailable-extensions" role="status">
      {withheld.map((diagnostic) => (
        <span key={diagnostic.pluginId}>
          {m(unavailableReasonCopy[diagnostic.unavailable!](diagnostic.pluginId))}
        </span>
      ))}
    </p>
  );
}

const HostComposerControllerContext = createContext<ComposerController | null>(null);

export function ComposerExtensionProvider({
  snapshot,
  onEdit,
  onSubmit,
  onContextEdit,
  onCancel,
  onRuntimeMode,
  onInteractionMode,
  onModelSelection,
  children,
}: {
  readonly snapshot: ComposerSnapshot;
  readonly onEdit: ComposerExtensionEdit;
  readonly onSubmit: ComposerExtensionSubmit;
  readonly onContextEdit?: ComposerExtensionContextEdit;
  readonly onCancel?: ComposerExtensionCancel;
  readonly onRuntimeMode?: ComposerExtensionRuntimeMode;
  readonly onInteractionMode?: ComposerExtensionInteractionMode;
  readonly onModelSelection?: ComposerExtensionModelSelection;
  readonly children?: ReactNode;
}) {
  // Child layout effects run before this provider publishes its new snapshot. The host callback
  // already sees the new commit, so it must reject actions from the previous controller revision.
  const isCurrent = (origin: ComposerExtensionOrigin) =>
    origin.expectedRevision === snapshot.revision &&
    origin.environmentId === snapshot.environmentId &&
    origin.draftKey === snapshot.draftKey;
  const edit = useStableCallback<Parameters<ComposerExtensionEdit>, boolean>(
    (origin, text, mode) => isCurrent(origin) && onEdit(origin, text, mode),
  );
  const submit = useStableCallback<Parameters<ComposerExtensionSubmit>, boolean>(
    (origin, mode) => isCurrent(origin) && onSubmit(origin, mode),
  );
  const editContext = useStableCallback<Parameters<ComposerExtensionContextEdit>, boolean>(
    (origin, change) => isCurrent(origin) && (onContextEdit?.(origin, change) ?? false),
  );
  const cancel = useStableCallback<Parameters<ComposerExtensionCancel>, boolean>(
    (origin) => isCurrent(origin) && (onCancel?.(origin) ?? false),
  );
  const runtimeMode = useStableCallback<Parameters<ComposerExtensionRuntimeMode>, boolean>(
    (origin, mode) => isCurrent(origin) && (onRuntimeMode?.(origin, mode) ?? false),
  );
  const interactionMode = useStableCallback<Parameters<ComposerExtensionInteractionMode>, boolean>(
    (origin, mode) => isCurrent(origin) && (onInteractionMode?.(origin, mode) ?? false),
  );
  const modelSelection = useStableCallback<Parameters<ComposerExtensionModelSelection>, boolean>(
    (origin, choice) => isCurrent(origin) && (onModelSelection?.(origin, choice) ?? false),
  );
  const [owner] = useState(() =>
    createHostComposerController(
      snapshot,
      edit,
      submit,
      editContext,
      cancel,
      runtimeMode,
      interactionMode,
      modelSelection,
    ),
  );

  const commands = useComposerUiCommands(owner.controller);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller subscription lifetime, including Strict Mode reconnects
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed host state to federated consumers without transferring draft ownership
  useLayoutEffect(() => owner.publish(snapshot), [owner, snapshot]);

  return (
    <UiCommandProvider runtime={commands}>
      <HostFeatureClientProvider
        key={JSON.stringify([
          snapshot.environmentId,
          snapshot.projectId,
          snapshot.threadId,
          snapshot.draftKey,
        ])}
        scope={snapshot}
      >
        <HostComposerControllerContext value={owner.controller}>
          <ComposerControllerProvider controller={owner.controller}>
            {children}
          </ComposerControllerProvider>
        </HostComposerControllerContext>
      </HostFeatureClientProvider>
    </UiCommandProvider>
  );
}

export function ComposerExtensionSurface({
  surface = "footer",
  children,
}: {
  readonly surface?: "editor" | "footer";
  readonly children?: ReactNode;
}) {
  const controller = useContext(HostComposerControllerContext);
  if (controller === null)
    throw new Error("Composer surface requires its retained host controller.");
  return (
    <PublicComposerExtensionSurface
      surface={surface}
      registry={getUiComposition()}
      controller={controller}
      ActionButton={ComposerExtensionActionButton}
      onError={reportComposerExtensionError}
    >
      {children}
      {surface === "footer" ? <UnavailableExtensionsNotice /> : null}
    </PublicComposerExtensionSurface>
  );
}

export function ComposerExtensionLayout(props: {
  readonly parts: ComposerHostParts;
  readonly disabled?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <ComposerLayoutSurface
      {...props}
      registry={getUiComposition()}
      ActionButton={ComposerExtensionActionButton}
      onError={reportComposerExtensionError}
    />
  );
}
