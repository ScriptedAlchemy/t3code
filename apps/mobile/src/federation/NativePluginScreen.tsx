import {
  StackActions,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { navigationPageTarget } from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import { NativePageHost, type NativePageController } from "@t3tools/plugin-api/native";
import type { NativePageEntry } from "@t3tools/plugin-api/native-registry";
import {
  decodeNativePageRouteParams,
  nativePageRouteParams,
  type NativePageRouteParams,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";
import { useGT } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { View } from "react-native";

import { RenderErrorBoundary } from "../components/RenderErrorBoundary";
import { AppBar } from "../components/ui/AppBar";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { EmptyState } from "../components/ui/EmptyState";
import { useBarOverlap } from "../components/ui/useBarInset";
import { createNativeComposerTokenInserter } from "./composerTokens";
import {
  currentNativePluginRegistry,
  currentNativePluginServices,
  useNativePluginPages,
} from "./nativePlugins";
import { openNativePage } from "./navigation";
import { createNativePageSession, type SubscribePageClose } from "./pageController";
import { RuntimeNavigationPage } from "./RuntimeNavigationPage";
import { bindNativeServerRead } from "./serverReads";

export function NativePluginRouteScreen({ route }: StaticScreenProps<NativePageRouteParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const pages = useNativePluginPages();
  const overlap = useBarOverlap();
  let target: NativePageTarget | undefined;
  try {
    target = decodeNativePageRouteParams(route.params);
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
  const { key: routeKey, name } = useRoute();
  const isSheet = name === "NativePluginSheet";
  const back = () => {
    // A cold deep link can be the first route; there is nothing to pop, so land on Home.
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.dispatch(StackActions.replace("Home"));
  };
  const subscribeClose: SubscribePageClose = (listener) =>
    navigation.addListener("beforeRemove", (event) => {
      if (event.defaultPrevented) return;
      // A different route can veto a multi-route pop after our own listeners run.
      listener(
        () =>
          navigation.getState()?.routes.some((candidate) => candidate.key === routeKey) ?? false,
      );
    });
  // No native page answers this route: the plugin's web page runs in the server's runtime instead.
  // Its result key is a web search parameter, so it is read from the raw params.
  const runtimeTarget =
    entry === undefined && !isSheet
      ? navigationPageTarget(route.params as Readonly<Record<string, unknown>>)
      : null;
  if (runtimeTarget)
    return (
      <RuntimeNavigationPage
        key={JSON.stringify(runtimeTarget)}
        target={runtimeTarget}
        nativePages={pages}
        isSheet={isSheet}
        back={back}
      />
    );
  const targetKey = target ? JSON.stringify(nativePageRouteParams(target)) : "invalid";
  const fallback = (
    <EmptyState
      title={gt`Extension unavailable`}
      detail={gt`This extension cannot run on this device. Your saved view is preserved.`}
    />
  );
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={entry?.declaration.title ?? gt`Extensions`}
        {...(isSheet ? { onClose: back } : { onBack: back })}
      />
      <View className="flex-1" style={{ marginTop: overlap }}>
        {target && entry?.status === "available" && entry.page ? (
          <RenderErrorBoundary
            resetKeys={[entry.release.releaseId, targetKey]}
            renderFallback={() => fallback}
          >
            <NativePageBody
              key={targetKey + entry.release.releaseId}
              entry={entry}
              target={target}
              back={back}
              subscribeClose={subscribeClose}
              fallback={fallback}
            />
          </RenderErrorBoundary>
        ) : entry?.status === "loading" ? (
          <AppActivityIndicator />
        ) : (
          fallback
        )}
      </View>
    </View>
  );
}

type NativePageSession = ReturnType<typeof createNativePageSession> & {
  readonly composer: ReturnType<typeof createNativeComposerTokenInserter> | undefined;
};

const subscribeNever = () => () => {};
const getUnavailable = () => false;

function NativePageBody(props: {
  readonly entry: NativePageEntry;
  readonly target: NativePageTarget;
  readonly back: () => void;
  readonly subscribeClose: SubscribePageClose;
  readonly fallback: ReactNode;
}) {
  // The route/release key owns this activation. Parent renders must not renew a revoked draft lease.
  const [activation] = useState(props);
  const [session, setSession] = useState<NativePageSession | null>(null);
  const [failed, setFailed] = useState(false);
  // Owns the page's public controller and draft lease; StrictMode and native navigation revoke each mount independently.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- binds and disposes the plugin's page lifetime to its host route.
  useEffect(() => {
    const { entry, target, back, subscribeClose } = activation;
    const registry = currentNativePluginRegistry();
    // Settings-only pages never create or acquire a draft lease, even from a thread-scoped link.
    const composer = entry.declaration.locations.includes("composer")
      ? createNativeComposerTokenInserter(target)
      : undefined;
    try {
      const mounted = createNativePageSession({
        entry,
        target,
        registry,
        bindServerRead: bindNativeServerRead,
        services: { container: currentNativePluginServices, subscribeClose },
        composer,
        isCurrent: () => currentNativePluginRegistry() === registry,
        open: (next, route) => openNativePage(next, route, route.parameters),
        back,
      });
      // oxlint-disable-next-line react/set-state-in-effect -- Acquiring subscribed draft/page resources must happen after mount, with cleanup for each mounted lifetime.
      setSession({ ...mounted, composer });
      return mounted.dispose;
    } catch {
      composer?.dispose();
      setFailed(true);
    }
  }, [activation]);
  return failed ? (
    activation.fallback
  ) : session ? (
    <NativePageContent entry={activation.entry} session={session} />
  ) : (
    <AppActivityIndicator />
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
    session.composer?.subscribe ?? subscribeNever,
    session.composer?.getSnapshot ?? getUnavailable,
    session.composer?.getSnapshot ?? getUnavailable,
  );
  const Component = props.entry.page!.Component;
  return (
    <NativePageHost controller={withComposerAvailability(session.controller, canInsert)}>
      <Component parameters={session.parameters} />
    </NativePageHost>
  );
}
