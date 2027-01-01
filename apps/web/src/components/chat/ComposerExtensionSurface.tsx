import { mergeProps } from "@base-ui/react/merge-props";
import {
  ComposerExtensionSurface as PublicComposerExtensionSurface,
  ComposerLayoutSurface,
  createComposerController,
  type ComposerHostParts,
  type ComposerActionButtonProps,
  type ComposerActions,
  type ComposerAvailableModel,
  type ComposerModelChoice,
  type ComposerSnapshot,
  type ComposerThreadHost,
} from "@t3tools/plugin-api/ui";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useLocale } from "gt-react";
import { useLayoutEffect, useState, type ReactNode } from "react";

import { useUiComposition, useUiCompositionValue } from "../../federation/uiComposition";
import { HostFeatureClientProvider } from "../../federation/featureClient";
import { registerComposerCommandTarget } from "../../federation/uiCommands";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { AppModelOption } from "../../modelSelection";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { ComposerControl } from "./ComposerControl";

export type ComposerExtensionOrigin = Pick<ComposerSnapshot, "environmentId" | "draftKey">;

type ComposerExtensionEdit = (
  origin: ComposerExtensionOrigin,
  text: string,
  mode: "append" | "replace",
) => boolean;

type ComposerExtensionSubmit = (origin: ComposerExtensionOrigin) => boolean;

type ComposerExtensionInteractionMode = (
  origin: ComposerExtensionOrigin,
  mode: ComposerSnapshot["interactionMode"],
) => boolean;

type ComposerExtensionModel = (
  origin: ComposerExtensionOrigin,
  choice: ComposerModelChoice,
) => boolean;

/** The models the picker would let the user choose, so a plugin is offered no others. */
export function selectableComposerModels(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey: string | null;
  readonly getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
}): ReadonlyArray<ComposerAvailableModel> {
  const { lockedProvider, lockedContinuationGroupKey } = input;
  return Object.freeze(
    input.entries
      .filter(
        (entry) =>
          isProviderInstancePickerReady(entry) &&
          (lockedProvider === null ||
            (entry.driverKind === lockedProvider &&
              (!lockedContinuationGroupKey ||
                entry.continuationGroupKey === lockedContinuationGroupKey))),
      )
      .flatMap(({ instanceId }) =>
        (input.modelOptionsByInstance.get(instanceId) ?? [])
          .filter(
            (option) =>
              !option.isUnavailable &&
              input.getModelDisabledReason(instanceId, option.slug) === null,
          )
          .map((option) => Object.freeze({ instanceId, model: option.slug, label: option.name })),
      ),
  );
}

const sameModel = (left: ComposerModelChoice | null, right: ComposerModelChoice | null) =>
  left?.instanceId === right?.instanceId && left?.model === right?.model;

const sameModels = (
  left: ReadonlyArray<ComposerAvailableModel>,
  right: ReadonlyArray<ComposerAvailableModel>,
) =>
  left === right ||
  (left.length === right.length &&
    left.every(
      (model, index) => sameModel(model, right[index]!) && model.label === right[index]!.label,
    ));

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
    snapshot.isRunning !== input.isRunning ||
    snapshot.interactionMode !== input.interactionMode ||
    !sameModel(snapshot.modelSelection, input.modelSelection) ||
    !sameModels(snapshot.availableModels, input.availableModels)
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
  chooseInteractionMode: ComposerExtensionInteractionMode,
  chooseModel: ComposerExtensionModel,
  committedRevision: () => number,
  thread: ComposerThreadHost | null,
  readThreadActions: () => ComposerThreadHost["actions"] | undefined,
) {
  const origin = Object.freeze({
    environmentId: snapshot.environmentId,
    draftKey: snapshot.draftKey,
  });
  return createComposerController(
    snapshot,
    {
      appendText: (text) => edit(origin, text, "append"),
      replaceText: (text) => edit(origin, text, "replace"),
      requestSubmit: () => submit(origin),
      requestInteractionMode: (mode) => chooseInteractionMode(origin, mode),
      requestModelSelection: (choice) => chooseModel(origin, choice),
      requestCompact: () => readThreadActions()?.requestCompact() === true,
      startTurn: async (request) => (await readThreadActions()?.startTurn(request)) === true,
    } satisfies ComposerActions,
    committedRevision,
    thread?.snapshot,
  );
}

export function ComposerExtensionActionButton(props: ComposerActionButtonProps) {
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
  readonly onInteractionMode: ComposerExtensionInteractionMode;
  readonly onModel: ComposerExtensionModel;
  readonly thread: ComposerThreadHost | null;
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
  onInteractionMode,
  onModel,
  thread,
  children,
  layoutParts,
}: ComposerExtensionSurfaceProps & { readonly snapshot: ComposerSnapshot }) {
  // A child layout effect can act before the host publishes this commit's snapshot.
  const committedRevision = useStableCallback(() => snapshot.revision);
  const edit = useStableCallback(onEdit);
  const submit = useStableCallback(onSubmit);
  const chooseInteractionMode = useStableCallback(onInteractionMode);
  const chooseModel = useStableCallback(onModel);
  const readThreadActions = useStableCallback(() => thread?.actions);
  const locale = useLocale();
  const [owner] = useState(() =>
    createHostComposerController(
      snapshot,
      edit,
      submit,
      chooseInteractionMode,
      chooseModel,
      committedRevision,
      thread,
      readThreadActions,
    ),
  );
  const isLayout = layoutParts !== undefined;
  const hasCommands = useUiCompositionValue((snapshot) => snapshot.commands.length > 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller subscription lifetime, including Strict Mode reconnects
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed host state to federated consumers without transferring draft ownership
  useLayoutEffect(() => owner.publish(snapshot), [owner, snapshot]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the thread's facts to federated consumers
  useLayoutEffect(() => {
    if (thread) owner.publishThread(thread.snapshot);
  }, [owner, thread]);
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
      locale={locale}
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
      locale={locale}
      onError={reportComposerExtensionError}
    >
      {children}
    </PublicComposerExtensionSurface>
  );
}
