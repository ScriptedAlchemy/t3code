import { pluginLists } from "@t3tools/client-runtime/pluginCatalog";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { serverEnvironment } from "../state/server";
import { toastManager } from "./ui/toast";

/** Features that moved from T3 Code into a plugin, and who had them on. */
const MOVED_FEATURES = [
  {
    pluginId: "t3/context-meter",
    wasOn: (settings: ClientSettings) => settings.contextWindowMeterEnabled,
    title: msg("The context window indicator is now a plugin"),
    description: msg("Install Context meter to see it in the composer again."),
  },
  {
    pluginId: "t3/plan-follow-ups",
    wasOn: (settings: ClientSettings) => settings.planModeEnabled,
    title: msg("Implementing a plan is now a plugin"),
    description: msg(
      "Install Plan follow-ups to implement a proposed plan here or in a new thread.",
    ),
  },
];
const PLUGIN_LIST_INPUT = {};

const answeredKey = (pluginId: string) => `t3code:plugin-offer-answered:v1:${pluginId}`;

function isAnswered(pluginId: string) {
  try {
    return getLocalStorageItem(answeredKey(pluginId), Schema.Boolean) === true;
  } catch {
    return false;
  }
}

function saveAnswer(pluginId: string) {
  try {
    setLocalStorageItem(answeredKey(pluginId), true, Schema.Boolean);
  } catch {}
}

/** Plugins run in the browser from the server that serves the page, so only its list counts. */
const catalogAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const config = get(serverEnvironment.configValueAtom(environmentId));
  if (config?.environment.capabilities.pluginCatalog !== true) return null;
  const result = get(serverEnvironment.pluginCatalog({ environmentId, input: PLUGIN_LIST_INPUT }));
  const catalog = Option.getOrNull(AsyncResult.value(result));
  return catalog && { environmentId, catalog };
}).pipe(Atom.withLabel("web-plugin-offer-catalog"));

/**
 * Offers the plugin to people who had its feature on, until they answer or install it. The list
 * of plugins is read only for them.
 */
export function startPluginOffers(router: AnyRouter, m: MessageResolver): () => void {
  const toasts = new Map<string, string>();
  let stopCatalog: (() => void) | undefined;
  const open = () =>
    isClientSettingsHydrated()
      ? MOVED_FEATURES.filter(
          ({ pluginId, wasOn }) => wasOn(getClientSettings()) && !isAnswered(pluginId),
        )
      : [];

  const offer = (listed: Atom.Type<typeof catalogAtom>) => {
    if (listed === null) return;
    const { installed, available } = pluginLists(listed.catalog, "");
    for (const { pluginId, title, description } of open()) {
      const isEntry = (plugin: { readonly pluginId: string }) => plugin.pluginId === pluginId;
      const shown = toasts.get(pluginId);
      if (installed.some(isEntry)) {
        // Uninstalling it later is an answer too, so it is not offered again.
        saveAnswer(pluginId);
        if (shown !== undefined) toastManager.close(shown);
        continue;
      }
      if (shown !== undefined || !available.some(isEntry)) continue;
      const answer = () => {
        saveAnswer(pluginId);
        toastManager.close(id);
      };
      const id = toastManager.add({
        title: m(title),
        description: m(description),
        timeout: 0,
        onClose: () => saveAnswer(pluginId),
        actionProps: {
          children: m(msg("View plugin")),
          onClick: () => {
            answer();
            void router.navigate({
              to: "/settings/plugins/$",
              params: { _splat: pluginId },
              search: {
                machine: listed.environmentId,
                project: undefined,
                checkout: undefined,
              },
            });
          },
        },
        data: {
          actionLayout: "stacked-end",
          secondaryActionProps: { children: m(msg("Dismiss")), onClick: answer },
          secondaryActionVariant: "ghost",
        },
      });
      toasts.set(pluginId, id);
    }
  };

  const update = () => {
    if (open().length === 0) return;
    if (stopCatalog) offer(appAtomRegistry.get(catalogAtom));
    else stopCatalog = appAtomRegistry.subscribe(catalogAtom, offer, { immediate: true });
  };
  const stopSettings = subscribeClientSettings(update);
  const stopHydration = subscribeClientSettingsHydration(update);
  update();
  return () => {
    stopSettings();
    stopHydration();
    stopCatalog?.();
  };
}
