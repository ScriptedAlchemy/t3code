import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  BrowserExtensionSurface as PublicBrowserExtensionSurface,
  createBrowserController,
  type BrowserActionButtonProps,
  type BrowserActionResult,
  type BrowserActions,
  type BrowserSnapshot,
} from "@t3tools/plugin-api/ui";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useLocale } from "gt-react";
import { useLayoutEffect, useState, type RefObject } from "react";

import { rendersServerTabNatively } from "~/browser/previewRuntime";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import type { ServerBrowserHandle } from "~/browser/ServerBrowserSurface";
import { recordVisitForThread } from "~/browserHistoryStore";
import { Button } from "~/components/ui/button";
import { HostFeatureClientProvider } from "~/federation/featureClient";
import { getUiComposition } from "~/federation/uiComposition";
import { useStableCallback } from "~/hooks/useStableCallback";
import { DEFAULT_LOCALE } from "~/i18n/locales";
import { randomUUID } from "~/lib/utils";
import {
  previewNavStatus,
  readThreadPreviewState,
  rememberPreviewUrl,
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

function ExtensionActionButton(props: BrowserActionButtonProps) {
  return <Button type="button" variant="ghost" size="xs" {...props} />;
}

/** What the host tells the user about the last toolbar action, in plain words. */
function browserResultMessage(result: BrowserActionResult) {
  switch (result.status) {
    case "dispatched":
      return <T>Done</T>;
    case "failed":
      return <T>Browser action failed</T>;
    case "refused":
      switch (result.reason) {
        case "not-controlling":
          return <T>Another viewer is controlling this page</T>;
        case "permission-denied":
          return <T>You don't have permission to control this preview</T>;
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

function ExtensionOwner(props: {
  readonly snapshot: BrowserSnapshot;
  readonly actions: BrowserActions;
}) {
  const locale = useLocale() ?? DEFAULT_LOCALE;
  const [owner] = useState(() => createBrowserController(props.snapshot, props.actions));
  const [result, setResult] = useState<BrowserActionResult | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the external controller lifetime, including Strict Mode reconnects
  useLayoutEffect(() => {
    owner.resume();
    return owner.dispose;
  }, [owner]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes committed preview observations to federated consumers
  useLayoutEffect(() => owner.publish(props.snapshot), [owner, props.snapshot]);
  return (
    <>
      <PublicBrowserExtensionSurface
        registry={getUiComposition()}
        controller={owner.controller}
        ActionButton={ExtensionActionButton}
        locale={locale}
        onError={(error, contributionId) => {
          console.error("A browser extension failed to render.", { contributionId, error });
        }}
        onResult={(next) => setResult(next)}
      />
      {result !== null ? (
        <span role="status" className="text-xs text-muted-foreground">
          {browserResultMessage(result)}
        </span>
      ) : null}
    </>
  );
}

export function BrowserExtensionSurface(props: {
  readonly threadRef: ScopedThreadRef;
  readonly session: PreviewSessionSnapshot;
  readonly serverEpoch: string | null;
  readonly desktopOverlay: DesktopPreviewOverlay | null;
  readonly renderer: BrowserSnapshot["renderer"];
  readonly streamControl: BrowserSnapshot["control"];
  readonly followActiveTab: boolean;
  readonly visible: boolean;
  readonly serverSurfaceRef: RefObject<ServerBrowserHandle | null>;
}) {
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
  const readState = useStableCallback((): PreviewExtensionState => {
    const live = readThreadPreviewState(threadRef);
    const selected = live.sessions[session.tabId];
    if (!selected || (props.followActiveTab && live.activeTabId !== session.tabId)) {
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
          navigate: previewBridge.navigate,
          reload: previewBridge.refresh,
        }
      : null,
    streamed: () => props.serverSurfaceRef.current,
    onNavigate: (url) => {
      rememberPreviewUrl(threadRef, url);
      if ((session.profileId ?? DEFAULT_BROWSER_PROFILE_ID) !== INCOGNITO_BROWSER_PROFILE_ID)
        recordVisitForThread(threadRef, url);
    },
  });
  return (
    <HostFeatureClientProvider
      key={snapshot.target.generation}
      snapshot={{ ...threadRef, projectId: thread?.projectId ?? null }}
    >
      <ExtensionOwner snapshot={snapshot} actions={actions} />
    </HostFeatureClientProvider>
  );
}
