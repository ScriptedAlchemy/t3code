import { mergeProps } from "@base-ui/react/merge-props";
import {
  ComposerExtensionSurface as PublicComposerExtensionSurface,
  createComposerController,
  type ComposerActionButtonProps,
  type ComposerSnapshot,
} from "@t3tools/plugin-api/ui";
import type { UiUnavailableReason } from "@t3tools/plugin-api/ui-registry";
import { msg, useMessages, type Msg } from "gt-react";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { getUiComposition, useUiCompositionValue } from "../../federation/uiComposition";
import { HostFeatureClientProvider } from "../../federation/featureClient";
import { registerComposerCommandTarget } from "../../federation/uiCommands";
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

export function useComposerExtension(input: Omit<ComposerSnapshot, "revision">) {
  // Navigation and settings plugins do not need a draft snapshot on each edit.
  const mode = useUiCompositionValue((snapshot) => {
    if (snapshot.editor !== null) return "editor";
    return snapshot.replacement !== null ||
      snapshot.toolbar.length > 0 ||
      snapshot.decorators.length > 0 ||
      snapshot.contextCodecs.length > 0 ||
      snapshot.hasComposerValidators ||
      snapshot.commands.length > 0
      ? "enabled"
      : "disabled";
  });
  const [snapshot, setSnapshot] = useState<ComposerSnapshot | null>(null);
  if (mode === "disabled") {
    if (snapshot !== null) setSnapshot(null);
    return { snapshot: null, hasEditor: false };
  }
  if (
    snapshot === null ||
    snapshot.environmentId !== input.environmentId ||
    snapshot.projectId !== input.projectId ||
    snapshot.threadId !== input.threadId ||
    snapshot.draftKey !== input.draftKey ||
    snapshot.text !== input.text ||
    snapshot.attachmentCount !== input.attachmentCount ||
    snapshot.canEdit !== input.canEdit ||
    snapshot.canSubmit !== input.canSubmit ||
    snapshot.disabledReason !== input.disabledReason ||
    snapshot.isRunning !== input.isRunning
  ) {
    const next = Object.freeze({
      ...input,
      revision:
        snapshot?.environmentId === input.environmentId && snapshot.draftKey === input.draftKey
          ? snapshot.revision + 1
          : 0,
    });
    setSnapshot(next);
    return { snapshot: next, hasEditor: mode === "editor" };
  }
  return { snapshot, hasEditor: mode === "editor" };
}

function createHostComposerController(
  snapshot: ComposerSnapshot,
  edit: ComposerExtensionEdit,
  submit: ComposerExtensionSubmit,
) {
  const origin = Object.freeze({
    environmentId: snapshot.environmentId,
    draftKey: snapshot.draftKey,
  });
  return createComposerController(snapshot, {
    appendText: (text) => edit(origin, text, "append"),
    replaceText: (text) => edit(origin, text, "replace"),
    requestSubmit: () => submit(origin),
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

interface ComposerExtensionSurfaceProps {
  readonly surface?: "editor" | "footer";
  readonly onEdit: ComposerExtensionEdit;
  readonly onSubmit: ComposerExtensionSubmit;
  readonly children?: ReactNode;
}

export function ComposerEditorExtensionSurface({
  snapshot,
  ...props
}: Omit<ComposerExtensionSurfaceProps, "surface"> & {
  readonly snapshot: ComposerSnapshot | null;
}) {
  if (!snapshot) return props.children;
  return (
    <ComposerExtensionSurface
      {...props}
      key={JSON.stringify([snapshot.environmentId, snapshot.draftKey])}
      surface="editor"
      snapshot={snapshot}
    />
  );
}

// One complete sentence per reason. The plugin id is a variable, so nothing is built from fragments.
const unavailableReasonCopy: Record<UiUnavailableReason, (plugin: string) => string | Msg> = {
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
};

/** Names each extension withheld because its declared web services could not be resolved. */
function UnavailableExtensionsNotice() {
  const m = useMessages();
  const diagnostics = useUiCompositionValue((snapshot) => snapshot.diagnostics);
  const withheld = diagnostics.flatMap(({ pluginId, unavailable }) =>
    unavailable === undefined ? [] : [{ pluginId, unavailable }],
  );
  if (withheld.length === 0) return null;
  return (
    <p data-testid="unavailable-extensions" role="status" className="text-muted-foreground text-xs">
      {withheld.map(({ pluginId, unavailable }) => (
        <span key={pluginId}>{m(unavailableReasonCopy[unavailable](pluginId))}</span>
      ))}
    </p>
  );
}

export function ComposerExtensionSurface({
  surface = "footer",
  snapshot,
  onEdit,
  onSubmit,
  children,
}: ComposerExtensionSurfaceProps & { readonly snapshot: ComposerSnapshot }) {
  const edit = useStableCallback(onEdit);
  const submit = useStableCallback(onSubmit);
  const [owner] = useState(() => createHostComposerController(snapshot, edit, submit));
  const hasCommands = useUiCompositionValue((snapshot) => snapshot.commands.length > 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller subscription lifetime, including Strict Mode reconnects
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed host state to federated consumers without transferring draft ownership
  useLayoutEffect(() => owner.publish(snapshot), [owner, snapshot]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers this draft to composer-scoped plugin commands while the footer is mounted
  useLayoutEffect(
    () =>
      surface === "footer" && hasCommands
        ? registerComposerCommandTarget(owner.controller)
        : undefined,
    [owner, surface, hasCommands],
  );

  const registry = getUiComposition();
  const composition = (
    <PublicComposerExtensionSurface
      surface={surface}
      registry={registry}
      controller={owner.controller}
      ActionButton={ComposerExtensionActionButton}
      onError={reportComposerExtensionError}
    >
      {children}
      {surface === "footer" && <UnavailableExtensionsNotice />}
    </PublicComposerExtensionSurface>
  );
  const { toolbar, decorators, replacement } = registry.getSnapshot();
  if (surface === "footer" && toolbar.length === 0 && decorators.length === 0 && !replacement) {
    return composition;
  }
  return (
    <HostFeatureClientProvider
      key={JSON.stringify([
        snapshot.environmentId,
        snapshot.projectId,
        snapshot.threadId,
        snapshot.draftKey,
      ])}
      scope={snapshot}
    >
      {composition}
    </HostFeatureClientProvider>
  );
}
