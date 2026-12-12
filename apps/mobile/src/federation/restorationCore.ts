import type { NavigationState } from "@react-navigation/native";
import {
  decodeNativePageRouteParams,
  nativePagePath,
  type NativePageRouteParams,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";

export interface NativePageRestorationStorage {
  readonly load: () => Promise<{ readonly nativePluginPage?: NativePageTarget | null }>;
  readonly save: (patch: {
    readonly nativePluginPage: NativePageTarget | null;
  }) => Promise<unknown>;
  readonly appUrl: () => string;
}

export function createNativePageRestoration(storage: NativePageRestorationStorage) {
  let lastRecorded: string | undefined;
  return {
    record(state: NavigationState | undefined): void {
      if (!state) return;
      const current = state.routes[state.index];
      if (current?.name === "NativePluginSheet") return;
      try {
        const target =
          current?.name === "NativePluginPage"
            ? decodeNativePageRouteParams(current.params as NativePageRouteParams)
            : null;
        const encoded = JSON.stringify(target);
        if (encoded === lastRecorded) return;
        lastRecorded = encoded;
        void storage.save({ nativePluginPage: target }).catch(() => {
          lastRecorded = undefined;
        });
      } catch {
        /* Invalid deep-link state is not saved. */
      }
    },
    async launchUrl(): Promise<string | null> {
      try {
        const { nativePluginPage } = await storage.load();
        if (!nativePluginPage) return null;
        return `${storage.appUrl()}${nativePagePath(nativePluginPage, "page").slice(1)}`;
      } catch {
        return null;
      }
    },
  };
}
