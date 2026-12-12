import { NativePageHost, type NativePageController } from "@t3tools/plugin-api/native";
import type { NativePluginRegistry, NativePageEntry } from "@t3tools/plugin-api/native-registry";
import {
  decodeNativePageRouteParams,
  NATIVE_SERVER_READ_CAPABILITY,
  nativePageRouteParams,
  type NativePageRouteParams,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import { createNativePageSession } from "./pageController";

type NativePageSessionInput = Parameters<typeof createNativePageSession>[0];

export function resolveNativePageRoute(
  params: NativePageRouteParams,
  pages: ReadonlyArray<NativePageEntry>,
) {
  let target: NativePageTarget | undefined;
  try {
    target = decodeNativePageRouteParams(params);
  } catch {
    target = undefined;
  }
  const entry =
    target === undefined
      ? undefined
      : pages.find(
          (page) =>
            page.release.pluginId === target.pluginId && page.declaration.localId === target.pageId,
        );
  const targetKey = target ? JSON.stringify(nativePageRouteParams(target)) : "invalid";
  return { target, entry, targetKey };
}

/** What a mounted page needs from the app; the route screen binds it to the live app services. */
export interface NativePageRouteHost {
  readonly registry: () => NativePluginRegistry;
  readonly services: () => NativePageSessionInput["services"];
  readonly createComposer: (target: NativePageTarget) => NativePageSessionInput["composer"] & {
    readonly subscribe: (listener: () => void) => () => void;
    readonly getSnapshot: () => boolean;
  };
  readonly bindServerRead: NativePageSessionInput["bindServerRead"];
  readonly openPage: NativePageSessionInput["open"];
  /** Wraps the page so a render failure shows the fallback and resets when the page changes. */
  readonly guard: (props: {
    readonly resetKeys: ReadonlyArray<unknown>;
    readonly fallback: ReactNode;
    readonly children: ReactNode;
  }) => ReactNode;
}

export function NativePluginPageSlot(props: {
  readonly route: ReturnType<typeof resolveNativePageRoute>;
  readonly host: NativePageRouteHost;
  readonly back: () => void;
  readonly subscribeClose: (listener: () => void) => () => void;
  readonly fallback: ReactNode;
  readonly loading: ReactNode;
}) {
  const { target, entry, targetKey } = props.route;
  if (target && entry?.status === "available" && entry.page) {
    return props.host.guard({
      resetKeys: [entry.release.releaseId, targetKey],
      fallback: props.fallback,
      children: (
        <NativePageBody
          key={targetKey + entry.release.releaseId}
          entry={entry}
          target={target}
          host={props.host}
          back={props.back}
          subscribeClose={props.subscribeClose}
          fallback={props.fallback}
          loading={props.loading}
        />
      ),
    });
  }
  return entry?.status === "loading" ? props.loading : props.fallback;
}

type NativePageSession = ReturnType<typeof createNativePageSession> & {
  readonly composer: ReturnType<NativePageRouteHost["createComposer"]>;
};

function subscribeServerReadClose(
  session: ReturnType<typeof createNativePageSession>,
  entry: NativePageEntry,
  subscribe: (listener: () => void) => () => void,
) {
  const unsubscribe = entry.release.requiredCapabilities.includes(NATIVE_SERVER_READ_CAPABILITY)
    ? subscribe(session.closeServerRead)
    : undefined;
  return () => {
    unsubscribe?.();
    session.dispose();
  };
}

function NativePageBody(props: {
  readonly entry: NativePageEntry;
  readonly target: NativePageTarget;
  readonly host: NativePageRouteHost;
  readonly back: () => void;
  readonly subscribeClose: (listener: () => void) => () => void;
  readonly fallback: ReactNode;
  readonly loading: ReactNode;
}) {
  // The route/release key owns this activation. Parent renders must not renew a revoked draft lease.
  const [activation] = useState(props);
  const [session, setSession] = useState<NativePageSession | null>(null);
  const [failed, setFailed] = useState(false);
  // Owns the page's public controller and draft lease; StrictMode and native navigation revoke each mount independently.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds and disposes the plugin's page lifetime to its host route.
  useEffect(() => {
    const { entry, target, host, back, subscribeClose } = activation;
    const registry = host.registry();
    const composer = host.createComposer(target);
    try {
      const mounted = createNativePageSession({
        entry,
        target,
        registry,
        services: host.services(),
        bindServerRead: host.bindServerRead,
        composer,
        isCurrent: () => host.registry() === registry,
        open: host.openPage,
        back,
      });
      // oxlint-disable-next-line react/set-state-in-effect -- Acquiring subscribed draft/page resources must happen after mount, with cleanup for each mounted lifetime.
      setSession({ ...mounted, composer });
      return subscribeServerReadClose(mounted, entry, subscribeClose);
    } catch {
      composer.dispose();
      setFailed(true);
    }
  }, [activation]);
  return failed ? (
    activation.fallback
  ) : session ? (
    <NativePageContent entry={activation.entry} session={session} />
  ) : (
    activation.loading
  );
}

function withComposerAvailability(controller: NativePageController, available: boolean) {
  return {
    ...controller,
    get canInsertComposerToken() {
      return available && controller.canInsertComposerToken;
    },
  };
}

function NativePageContent(props: {
  readonly entry: NativePageEntry;
  readonly session: NativePageSession;
}) {
  const { session } = props;
  const canInsert = useSyncExternalStore(
    session.composer.subscribe,
    session.composer.getSnapshot,
    session.composer.getSnapshot,
  );
  const Component = props.entry.page!.Component;
  return (
    <NativePageHost controller={withComposerAvailability(session.controller, canInsert)}>
      <Component parameters={session.parameters} />
    </NativePageHost>
  );
}
