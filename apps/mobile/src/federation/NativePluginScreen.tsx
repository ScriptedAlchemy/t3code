import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { type NativePageRouteParams } from "@t3tools/plugin-api/native-release";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { RenderErrorBoundary } from "../components/RenderErrorBoundary";
import { AppBar } from "../components/ui/AppBar";
import { AppActivityIndicator } from "../components/ui/AppActivityIndicator";
import { EmptyState } from "../components/ui/EmptyState";
import { SheetCloseButton } from "../components/ui/SheetHeader";
import { useBarOverlap } from "../components/ui/useBarInset";
import { createNativeComposerTokenInserter } from "./composerTokens";
import {
  NativePluginPageSlot,
  resolveNativePageRoute,
  type NativePageRouteHost,
} from "./NativePluginRoute";
import {
  currentNativePluginRegistry,
  currentNativePluginServices,
  useNativePluginPages,
} from "./nativePlugins";
import { openNativePage } from "./navigation";
import { bindNativeServerRead } from "./serverReads";

const pageHost: NativePageRouteHost = {
  registry: currentNativePluginRegistry,
  services: currentNativePluginServices,
  createComposer: createNativeComposerTokenInserter,
  bindServerRead: bindNativeServerRead,
  openPage: (entry, target) => openNativePage(entry, target, target.parameters),
  guard: ({ resetKeys, fallback, children }) => (
    <RenderErrorBoundary resetKeys={resetKeys} renderFallback={() => fallback}>
      {children}
    </RenderErrorBoundary>
  ),
};

export function NativePluginRouteScreen({ route }: StaticScreenProps<NativePageRouteParams>) {
  const gt = useGT();
  const navigation = useNavigation();
  const pages = useNativePluginPages();
  const overlap = useBarOverlap();
  const resolved = resolveNativePageRoute(route.params, pages);
  const { entry } = resolved;
  const back = () => navigation.goBack();
  const subscribeClose = (listener: () => void) => navigation.addListener("beforeRemove", listener);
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
        leading={
          entry?.declaration.presentation === "sheet" ? (
            <SheetCloseButton onClose={back} />
          ) : undefined
        }
      />
      <View className="flex-1" style={{ marginTop: overlap }}>
        <NativePluginPageSlot
          route={resolved}
          host={pageHost}
          back={back}
          subscribeClose={subscribeClose}
          fallback={fallback}
          loading={<AppActivityIndicator />}
        />
      </View>
    </View>
  );
}
