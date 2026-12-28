import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { DEFAULT_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import {
  BrowserExtensionSurface as PublicBrowserExtensionSurface,
  createBrowserController,
  observeBrowserTarget,
  type BrowserActionButtonProps,
  type BrowserActionResult,
  type BrowserSnapshot,
  type BrowserController,
  type BrowserContributionScope,
} from "@t3tools/plugin-api/ui";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useLocale } from "gt-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";

import { createPortal } from "react-dom";
import { Ellipsis } from "lucide-react";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";

import { rendersServerTabNatively } from "~/browser/previewRuntime";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { Button } from "~/components/ui/button";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition, useUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { DEFAULT_LOCALE } from "~/i18n/locales";
import { randomUUID } from "~/lib/utils";
import {
  previewNavStatus,
  previewStateAtom,
  readThreadPreviewState,
  type DesktopPreviewOverlay,
} from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadShell } from "~/state/entities";
import { readPrimaryEnvironmentId } from "~/state/environments";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import { previewBridge } from "./previewBridge";
import {
  createPreviewExtensionActions,
  previewExtensionDisabledReason,
  type PreviewExtensionState,
} from "./previewExtensionActions";

function bindingKey(
  threadRef: ScopedThreadRef,
  serverEpoch: string | null,
  session: PreviewSessionSnapshot,
  renderer: BrowserSnapshot["renderer"],
) {
  return JSON.stringify([
    threadRef.environmentId,
    threadRef.threadId,
    serverEpoch,
    session.tabId,
    session.runtime ?? "desktop",
    session.headless ?? false,
    session.profileId ?? DEFAULT_BROWSER_PROFILE_ID,
    renderer,
  ]);
}

export function PreviewNavigationBlockedMessage() {
  return <T>A browser extension blocked this address</T>;
}

function ExtensionActionButton(props: BrowserActionButtonProps) {
  return <Button type="button" variant="ghost" size="xs" {...props} />;
}

/** What the host tells the user about the last toolbar action, in plain words. */
function browserResultMessage(result: BrowserActionResult) {
  switch (result.status) {
    case "dispatched":
      return <T>Sent</T>;
    case "failed":
      return <T>Browser action failed</T>;
    case "refused":
      switch (result.reason) {
        case "not-controlling":
          return <T>Couldn’t take control of this page</T>;
        case "permission-denied":
          return <T>You don't have permission to control this preview</T>;
        case "navigation-policy":
          return <PreviewNavigationBlockedMessage />;
        case "invalid-url":
          return <T>That address can't be opened</T>;
        case "stale-target":
          return <T>This preview changed. Try again</T>;
        case "inactive":
        case "unavailable":
          return <T>Browser action unavailable</T>;
      }
  }
}

type UiComposition = ReturnType<typeof useUiComposition>;

/** Feedback belongs to the contribution instance, in one installed composition, that acted. */
interface ActionFeedback {
  readonly result: BrowserActionResult;
  readonly registry: UiComposition;
  readonly contributionId: string;
  readonly instanceId: number;
}

function contributionInstance(
  { browserToolbar, browserMenu, browserPanels }: ReturnType<UiComposition["getSnapshot"]>,
  contributionId: string,
) {
  return [...browserToolbar, ...browserMenu, ...browserPanels].find(
    (entry) => entry.id === contributionId,
  )?.instanceId;
}

function ExtensionMenuItem(props: BrowserActionButtonProps) {
  return <MenuItem {...props} />;
}

function PreviewExtensionSlots(props: {
  readonly controller: BrowserController;
  readonly scope: BrowserContributionScope;
  readonly panelContainer?: HTMLDivElement | null | undefined;
}) {
  const registry = useUiComposition();
  const composition = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  const { browserMenu, browserPanels } = composition;
  const [panelOpen, setPanelOpen] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a renderer, control, loading or availability change outdates the feedback shown before it
  useEffect(
    () => observeBrowserTarget(props.controller, () => setFeedback(null)),
    [props.controller],
  );
  const result =
    feedback?.registry === registry &&
    contributionInstance(composition, feedback.contributionId) === feedback.instanceId
      ? feedback.result
      : null;
  const panelId = useId();
  const locale = useLocale() ?? DEFAULT_LOCALE;
  const gt = useGT();
  const shared = {
    registry,
    controller: props.controller,
    clientScope: props.scope,
    Provider: HostFeatureClientProvider,
    locale,
    onError: (error: unknown, contributionId: string) => {
      console.error("A browser extension failed to render.", { contributionId, error });
    },
    onResult: (result: BrowserActionResult, contributionId: string) => {
      const instanceId = contributionInstance(registry.getSnapshot(), contributionId);
      if (instanceId !== undefined) setFeedback({ result, registry, contributionId, instanceId });
    },
  };
  const hasPanels = props.panelContainer != null && browserPanels.length > 0;
  return (
    <>
      <PublicBrowserExtensionSurface {...shared} ActionButton={ExtensionActionButton} />
      {browserMenu.length > 0 || hasPanels ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Browser extensions`}
              />
            }
          >
            <Ellipsis />
          </MenuTrigger>
          <MenuPopup align="end">
            <PublicBrowserExtensionSurface
              {...shared}
              surface="browserMenu"
              ActionButton={ExtensionMenuItem}
            />
            {hasPanels ? (
              <MenuItem aria-controls={panelId} onClick={() => setPanelOpen(!panelOpen)}>
                {panelOpen ? gt`Hide extension panels` : gt`Show extension panels`}
              </MenuItem>
            ) : null}
          </MenuPopup>
        </Menu>
      ) : null}
      {panelOpen && hasPanels && props.panelContainer
        ? createPortal(
            <section
              id={panelId}
              aria-label={gt`Browser extension panels`}
              className="max-h-48 overflow-auto border-b border-border"
            >
              <PublicBrowserExtensionSurface
                {...shared}
                surface="browserPanels"
                ActionButton={ExtensionActionButton}
              />
            </section>,
            props.panelContainer,
          )
        : null}
      {result !== null ? (
        <span role="status" className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
          {browserResultMessage(result)}
        </span>
      ) : null}
    </>
  );
}

function ExtensionOwner(props: {
  readonly snapshot: BrowserSnapshot;
  readonly actions: ReturnType<typeof createPreviewExtensionActions>;
  readonly scope: BrowserContributionScope;
  readonly panelContainer?: HTMLDivElement | null | undefined;
}) {
  const [owner] = useState(() => {
    let lifetime = new AbortController();
    const actionSignal = (contribution?: AbortSignal) =>
      contribution ? AbortSignal.any([lifetime.signal, contribution]) : lifetime.signal;
    const controller = createBrowserController(props.snapshot, {
      navigate: (url, contribution) => props.actions.navigate(url, actionSignal(contribution)),
      reload: (contribution) => props.actions.reload(actionSignal(contribution)),
    });
    return {
      ...controller,
      mount: () => {
        if (lifetime.signal.aborted) lifetime = new AbortController();
        controller.resume();
        return () => {
          lifetime.abort();
          controller.dispose();
        };
      },
    };
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller lifetime, including Strict Mode reconnects
  useLayoutEffect(owner.mount, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed preview observations to federated consumers
  useLayoutEffect(() => owner.publish(props.snapshot), [owner, props.snapshot]);
  return (
    <PreviewExtensionSlots
      controller={owner.controller}
      scope={props.scope}
      panelContainer={props.panelContainer}
    />
  );
}

export function BrowserExtensionSurface(props: {
  readonly panelContainer?: HTMLDivElement | null;
  readonly threadRef: ScopedThreadRef;
  readonly session: PreviewSessionSnapshot;
  readonly serverEpoch: string | null;
  readonly desktopOverlay: DesktopPreviewOverlay | null;
  readonly renderer: BrowserSnapshot["renderer"];
  readonly streamControl: BrowserSnapshot["control"];
  readonly followActiveTab: boolean;
  readonly visible: boolean;
  readonly serverSurfaceRef: RefObject<ServerBrowserHandle | null>;
  readonly onNavigate: (url: string) => void;
  readonly onLeavePage: () => void;
}) {
  const registry = useUiComposition();
  const { browserToolbar, browserMenu, browserPanels } = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  );
  return props.visible && browserToolbar.length + browserMenu.length + browserPanels.length > 0 ? (
    <SelectedBrowserExtensions {...props} />
  ) : null;
}

function SelectedBrowserExtensions(props: Parameters<typeof BrowserExtensionSurface>[0]) {
  const { threadRef, session, renderer } = props;
  const thread = useQuietThreadShell(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const transportAtom = environmentSession.transportSessionAtom(threadRef.environmentId);
  const transport = useAtomValue(transportAtom);
  const connection = Option.getOrNull(AsyncResult.getOrElse(transport, () => Option.none()));
  const key = bindingKey(threadRef, props.serverEpoch, session, renderer);
  const runtimeTabId = previewRuntimeTabId(threadRef, props.serverEpoch, session.tabId);
  const [lifetime, setLifetime] = useState(() => ({
    key,
    connection,
    revision: 0,
    id: randomUUID(),
  }));
  let currentLifetime = lifetime;
  if (lifetime.key !== key || lifetime.connection !== connection) {
    currentLifetime = { ...lifetime, key, connection, revision: lifetime.revision + 1 };
    setLifetime(currentLifetime);
  }
  const binding = { key, runtimeTabId, connection };
  const nav = previewNavStatus(session, props.desktopOverlay);
  const state: PreviewExtensionState = {
    binding,
    renderer,
    visible: props.visible,
    canOperate,
    control:
      renderer === "streamed" ? props.streamControl : (props.desktopOverlay?.controller ?? "none"),
    hasPage: nav._tag !== "Idle",
    ready: renderer === "streamed" || props.desktopOverlay !== null,
  };
  const reason = previewExtensionDisabledReason(state);
  const snapshot: BrowserSnapshot = {
    target: {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      tabId: session.tabId,
      generation: currentLifetime.id + ":" + currentLifetime.revision,
    },
    renderer,
    displayUrl: nav._tag === "Idle" ? "" : nav.url,
    title: nav._tag === "Idle" ? "" : nav.title,
    loading: props.desktopOverlay?.loading ?? nav._tag === "Loading",
    control: state.control,
    canNavigate: reason === null,
    canReload: reason === null && state.hasPage,
    disabledReason: reason,
  };
  const subscribe = useStableCallback((listener: () => void) => {
    const unsubscribePreview = appAtomRegistry.subscribe(
      previewStateAtom(scopedThreadKey(threadRef)),
      listener,
    );
    const unsubscribeTransport = appAtomRegistry.subscribe(transportAtom, listener);
    const unsubscribePermission = appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(threadRef.environmentId),
      listener,
    );
    return () => {
      unsubscribePreview();
      unsubscribeTransport();
      unsubscribePermission();
    };
  });
  const readState = useStableCallback((): PreviewExtensionState => {
    const live = readThreadPreviewState(threadRef);
    const selected = live.sessions[session.tabId];
    if (
      !selected ||
      live.closingTabIds.has(session.tabId) ||
      (props.followActiveTab && live.activeTabId !== session.tabId)
    ) {
      return { ...state, binding: null };
    }
    const liveRenderer =
      selected.runtime === "server" &&
      !rendersServerTabNatively(threadRef.environmentId, readPrimaryEnvironmentId(), selected)
        ? "streamed"
        : previewBridge
          ? "native"
          : "unavailable";
    const overlay = liveRenderer === "native" ? (live.desktopByTabId[session.tabId] ?? null) : null;
    const liveConnection = Option.getOrNull(
      AsyncResult.getOrElse(appAtomRegistry.get(transportAtom), () => Option.none()),
    );
    return {
      binding: {
        key: bindingKey(threadRef, live.serverEpoch, selected, liveRenderer),
        runtimeTabId: previewRuntimeTabId(threadRef, live.serverEpoch, selected.tabId),
        connection: liveConnection,
      },
      renderer: liveRenderer,
      visible: props.visible,
      canOperate: readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
      control: liveRenderer === "streamed" ? props.streamControl : (overlay?.controller ?? "none"),
      hasPage: previewNavStatus(selected, overlay)._tag !== "Idle",
      ready:
        liveRenderer === "streamed" ? props.serverSurfaceRef.current !== null : overlay !== null,
    };
  });
  const actions = createPreviewExtensionActions(binding, readState, {
    native: previewBridge
      ? {
          navigate: (id, url) => {
            props.onLeavePage();
            return previewBridge!.navigate(id, url);
          },
          reload: (id) => {
            props.onLeavePage();
            return previewBridge!.refresh(id);
          },
        }
      : null,
    streamed: () => props.serverSurfaceRef.current,
    deniesNavigation: (url) => getUiComposition().deniesPreviewNavigation(url),
    subscribe,
    onNavigate: props.onNavigate,
  });
  return (
    <ExtensionOwner
      key={snapshot.target.generation}
      scope={{ ...threadRef, projectId: thread?.projectId ?? null }}
      snapshot={snapshot}
      actions={actions}
      panelContainer={props.panelContainer}
    />
  );
}
