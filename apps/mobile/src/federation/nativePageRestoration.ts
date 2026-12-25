import type { NavigationState } from "@react-navigation/native";
import {
  decodeNativePageRouteParams,
  nativePagePath,
  type NativePageRouteParams,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";

export function createNativePageRestoration(input: {
  readonly hasSelection: () => boolean;
  readonly load: () => Promise<NativePageTarget | null | undefined>;
  readonly save: (target: NativePageTarget | null) => Promise<unknown>;
  readonly link: (path: string) => string;
}) {
  let lastRecorded: string | undefined;

  function recordNativePluginPage(state: NavigationState | undefined): void {
    // Launching without a selection must not clear the saved page; only a dismissal
    // in a selected build (navigating away from the page) clears it.
    if (!input.hasSelection()) return;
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
      void input.save(target).catch(() => {
        lastRecorded = undefined;
      });
    } catch {
      /* Invalid deep-link state is not saved. */
    }
  }

  async function launchNativePluginPage(): Promise<string | null> {
    // A build without a native selection has no page to restore.
    if (!input.hasSelection()) return null;
    try {
      const nativePluginPage = await input.load();
      if (!nativePluginPage) return null;
      return input.link(nativePagePath(nativePluginPage, "page"));
    } catch {
      return null;
    }
  }
  return { recordNativePluginPage, launchNativePluginPage };
}
