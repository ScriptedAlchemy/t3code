import { mergeProps } from "@base-ui/react/merge-props";
import {
  ComposerExtensionSurface as PublicComposerExtensionSurface,
  ComposerLayoutSurface,
  createComposerController,
  type ComposerHostParts,
  type ComposerActionButtonProps,
  type ComposerSnapshot,
} from "@t3tools/plugin-api/ui";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { useUiComposition, useUiCompositionValue } from "../../federation/uiComposition";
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
      snapshot.composerPreparers.length > 0 ||
      snapshot.layout !== null ||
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
  readonly layoutParts?: ComposerHostParts;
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

export function ComposerExtensionLayout({
  snapshot,
  ...props
}: Omit<ComposerExtensionSurfaceProps, "surface" | "layoutParts"> & {
  readonly snapshot: ComposerSnapshot | null;
  readonly parts: ComposerHostParts;
}) {
  if (!snapshot) return props.children;
  return (
    <ComposerExtensionSurface
      {...props}
      key={JSON.stringify([snapshot.environmentId, snapshot.draftKey])}
      snapshot={snapshot}
      layoutParts={props.parts}
    />
  );
}

export function ComposerExtensionSurface({
  surface = "footer",
  snapshot,
  onEdit,
  onSubmit,
  children,
  layoutParts,
}: ComposerExtensionSurfaceProps & { readonly snapshot: ComposerSnapshot }) {
  const edit = useStableCallback(onEdit);
  const submit = useStableCallback(onSubmit);
  const [owner] = useState(() => createHostComposerController(snapshot, edit, submit));
  const isLayout = layoutParts !== undefined;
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
      surface === "footer" && !isLayout && hasCommands
        ? registerComposerCommandTarget(owner.controller)
        : undefined,
    [owner, surface, isLayout, hasCommands],
  );

  const registry = useUiComposition();
  const renderContribution = (
    entry: { pluginId: string; instanceId: number },
    children: ReactNode,
  ) => (
    <HostFeatureClientProvider
      key={JSON.stringify([
        snapshot.environmentId,
        snapshot.projectId,
        snapshot.threadId,
        snapshot.draftKey,
        entry.instanceId,
      ])}
      pluginId={entry.pluginId}
      scope={snapshot}
    >
      {children}
    </HostFeatureClientProvider>
  );
  return layoutParts ? (
    <ComposerLayoutSurface
      registry={registry}
      renderContribution={renderContribution}
      controller={owner.controller}
      parts={layoutParts}
      ActionButton={ComposerExtensionActionButton}
      onError={reportComposerExtensionError}
    >
      {children}
    </ComposerLayoutSurface>
  ) : (
    <PublicComposerExtensionSurface
      surface={surface}
      registry={registry}
      renderContribution={renderContribution}
      controller={owner.controller}
      ActionButton={ComposerExtensionActionButton}
      onError={reportComposerExtensionError}
    >
      {children}
    </PublicComposerExtensionSurface>
  );
}
