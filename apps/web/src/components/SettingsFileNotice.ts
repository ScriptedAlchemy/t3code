import {
  createSettingsFileNoticesAtom,
  hideSettingsFileNotice,
  type HiddenSettingsFileNotices,
  type SettingsFileNotice,
  settingsFileNoticeText,
  visibleSettingsFileNotices,
} from "@t3tools/client-runtime/settings-file-notice";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";
import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { stackedThreadToast, toastManager } from "./ui/toast";

const HIDDEN_KEY = "t3code:settings-file-notices-hidden";
const WINDOW_LOCK = "t3code:settings-file-notices";
const HiddenNotices = Schema.Record(Schema.String, Schema.Number);
const NONE_HIDDEN: HiddenSettingsFileNotices = {};

const noticesAtom = createSettingsFileNoticesAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
});

/** Runs `onChange` as this window becomes, or stops being, the one the user last came to. */
function followActiveWindow(onChange: (active: boolean) => void): () => void {
  // Browsers offer no locks on an insecure origin, so there every window counts as active.
  const locks = navigator.locks as LockManager | undefined;
  if (locks === undefined) {
    onChange(true);
    return () => undefined;
  }
  let release: (() => void) | null = null;
  const claim = () => {
    if (release !== null || document.visibilityState !== "visible") return;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lose = () => {
      release = null;
      onChange(false);
    };
    // Another window's claim steals the lock, which rejects this request.
    void locks
      .request(WINDOW_LOCK, { steal: true }, () => {
        onChange(true);
        return held;
      })
      .then(lose, lose);
  };
  claim();
  document.addEventListener("visibilitychange", claim);
  window.addEventListener("focus", claim);
  return () => {
    document.removeEventListener("visibilitychange", claim);
    window.removeEventListener("focus", claim);
    release?.();
  };
}

/** Shows the notice and returns a withdraw that closes it without hiding it on other windows. */
function showNotice(notice: SettingsFileNotice, m: MessageResolver): () => void {
  let withdrawn = false;
  const id = toastManager.add({
    ...stackedThreadToast({ type: "warning", timeout: 0, ...settingsFileNoticeText(notice, m) }),
    onClose: () => {
      if (withdrawn) return;
      writeLocalStorageValue(
        HIDDEN_KEY,
        (hidden) => hideSettingsFileNotice(hidden, notice),
        NONE_HIDDEN,
        HiddenNotices,
      );
    },
  });
  return () => {
    withdrawn = true;
    toastManager.close(id);
  };
}

/**
 * Warns, until dismissed or fixed, that a connected machine rejected its settings file. Only the
 * window in use shows it, and reconnects do not repeat it.
 */
export function startSettingsFileNotices(m: MessageResolver): () => void {
  const shown = new Map<
    EnvironmentId,
    { readonly notice: SettingsFileNotice; readonly withdraw: () => void }
  >();
  let active = false;
  const sync = () => {
    const visible = active
      ? visibleSettingsFileNotices(
          appAtomRegistry.get(noticesAtom),
          readLocalStorageValue(HIDDEN_KEY, NONE_HIDDEN, HiddenNotices),
        )
      : [];
    const next = new Map(visible.map((notice) => [notice.environmentId, notice]));
    for (const [environmentId, { notice, withdraw }] of shown) {
      if (next.get(environmentId) === notice) continue;
      shown.delete(environmentId);
      withdraw();
    }
    for (const [environmentId, notice] of next) {
      if (shown.has(environmentId)) continue;
      shown.set(environmentId, { notice, withdraw: showNotice(notice, m) });
    }
  };
  const stops = [
    appAtomRegistry.subscribe(noticesAtom, sync),
    subscribeLocalStorageKey(HIDDEN_KEY, sync),
    followActiveWindow((value) => {
      active = value;
      sync();
    }),
  ];
  return () => {
    for (const stop of stops) stop();
    active = false;
    sync();
  };
}
