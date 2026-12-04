import { mergeProps } from "@base-ui/react/merge-props";
import { type ExtensionContextRecord } from "@t3tools/contracts";
import type { UiUnavailableReason } from "@t3tools/plugin-api/ui-registry";
import {
  ComposerExtensionSurface as PublicComposerExtensionSurface,
  createComposerController,
  type ComposerActionButtonProps,
  type ComposerSnapshot,
} from "@t3tools/plugin-api/ui";
import { msg, useMessages } from "gt-react";
import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";

import { getUiComposition } from "../../federation/uiComposition";
import { HostFeatureClientProvider } from "../../federation/featureClient";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ComposerControl } from "./ComposerControl";

export type ComposerExtensionOrigin = Pick<ComposerSnapshot, "environmentId" | "draftKey">;

type ComposerExtensionEdit = (
  origin: ComposerExtensionOrigin,
  text: string,
  mode: "append" | "replace",
) => boolean;

type ComposerExtensionSubmit = (origin: ComposerExtensionOrigin) => boolean;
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
) {
  const origin = Object.freeze({
    environmentId: snapshot.environmentId,
    draftKey: snapshot.draftKey,
  });
  return createComposerController(snapshot, {
    appendText: (text) => edit(origin, text, "append"),
    replaceText: (text) => edit(origin, text, "replace"),
    requestSubmit: () => submit(origin),
    addContext: (record) => editContext?.(origin, { add: record }) ?? false,
    removeContext: (contextId) => editContext?.(origin, { remove: contextId }) ?? false,
  });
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
    msg("The {plugin} extension is unavailable because its plugin release could not be loaded.", {
      plugin,
    }),
  "dependency-cycle": (plugin) =>
    msg(
      "The {plugin} extension is unavailable because its services depend on each other in a cycle.",
      { plugin },
    ),
  "ambiguous-service": (plugin) =>
    msg(
      "The {plugin} extension is unavailable because more than one plugin provides a service it needs.",
      { plugin },
    ),
  "missing-service": (plugin) =>
    msg(
      "The {plugin} extension is unavailable because no loaded plugin provides a service it needs.",
      { plugin },
    ),
  "unavailable-provider": (plugin) =>
    msg(
      "The {plugin} extension is unavailable because a plugin providing a service it needs is unavailable.",
      { plugin },
    ),
  "acquisition-failed": (plugin) =>
    msg("The {plugin} extension is unavailable because a service it needs failed to start.", {
      plugin,
    }),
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

export function ComposerExtensionSurface({
  surface = "footer",
  snapshot,
  onEdit,
  onSubmit,
  onContextEdit,
  children,
}: {
  readonly snapshot: ComposerSnapshot;
  readonly surface?: "editor" | "footer";
  readonly onEdit: ComposerExtensionEdit;
  readonly onSubmit: ComposerExtensionSubmit;
  readonly onContextEdit?: ComposerExtensionContextEdit;
  readonly children?: ReactNode;
}) {
  const edit = useStableCallback(onEdit);
  const submit = useStableCallback(onSubmit);
  const editContext = useStableCallback(onContextEdit ?? (() => false));
  const [owner] = useState(() => createHostComposerController(snapshot, edit, submit, editContext));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller subscription lifetime, including Strict Mode reconnects
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed host state to federated consumers without transferring draft ownership
  useLayoutEffect(() => owner.publish(snapshot), [owner, snapshot]);

  return (
    <HostFeatureClientProvider
      key={JSON.stringify([
        snapshot.environmentId,
        snapshot.projectId,
        snapshot.threadId,
        snapshot.draftKey,
      ])}
      snapshot={snapshot}
    >
      <PublicComposerExtensionSurface
        surface={surface}
        registry={getUiComposition()}
        controller={owner.controller}
        ActionButton={ComposerExtensionActionButton}
        onError={reportComposerExtensionError}
      >
        {children}
        {surface === "footer" ? <UnavailableExtensionsNotice /> : null}
      </PublicComposerExtensionSurface>
    </HostFeatureClientProvider>
  );
}
