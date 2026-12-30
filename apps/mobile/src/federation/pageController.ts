import type { ClientServiceContainer } from "@t3tools/client-runtime/client-feature-services";
import { createNativeServiceSession } from "@t3tools/client-runtime/native-feature-services";
import type { NativePageController } from "@t3tools/plugin-api/native";
import type { NativePageEntry, NativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  declaresNativeServices,
  decodeNativePageTarget,
  NATIVE_SERVER_READ_CAPABILITY,
  type NativeComposerToken,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";

export type SubscribePageClose = (listener: (wasPrevented?: () => boolean) => void) => () => void;

export function createNativePageSession(input: {
  readonly entry: NativePageEntry;
  readonly target: NativePageTarget;
  readonly registry: NativePluginRegistry;
  readonly bindServerRead?: (
    scope: NativePageController["scope"],
    release: NativePageEntry["release"],
    isCurrent: () => boolean,
  ) => {
    readonly read: NativePageController["readServer"];
    readonly dispose: () => void;
  };
  /** Required, so a host that forgets it fails to compile instead of refusing every call. */
  readonly services: {
    readonly container: () => ClientServiceContainer | undefined;
    /** Fires when the route starts closing, before its screen unmounts. */
    readonly subscribeClose: SubscribePageClose;
  };
  readonly isCurrent: () => boolean;
  readonly open: (entry: NativePageEntry, target: NativePageTarget) => boolean;
  readonly back: () => void;
  readonly composer?: {
    readonly canInsert: boolean;
    readonly insert: (token: NativeComposerToken) => boolean;
    readonly dispose: () => void;
  };
}) {
  const { entry, registry } = input;
  const { pluginId, pageId, parameters: supplied, ...scope } = decodeNativePageTarget(input.target);
  if (
    pluginId !== entry.release.pluginId ||
    pageId !== entry.declaration.localId ||
    entry.status !== "available" ||
    !registry.getSnapshot().includes(entry)
  )
    throw new Error("Native page target is no longer available.");
  const parameters = decodeNativePageTarget({
    ...input.target,
    parameters: entry.page?.decodeParameters?.(supplied ?? {}) ?? supplied ?? {},
  }).parameters!;
  // Only a page declared for the composer may ever hold a draft lease, however it was reached.
  const composerAllowed = entry.declaration.locations.includes("composer");
  let disposed = false;
  let closing = false;
  Object.freeze(scope);
  const current = () => !disposed && input.isCurrent() && registry.getSnapshot().includes(entry);
  const active = () => !closing && current();
  const serverRead = entry.release.requiredCapabilities.includes(NATIVE_SERVER_READ_CAPABILITY)
    ? input.bindServerRead?.(scope, entry.release, active)
    : undefined;
  const services = declaresNativeServices(entry.release)
    ? createNativeServiceSession({
        pluginId,
        scope,
        container: input.services.container,
        isCurrent: active,
      })
    : undefined;
  const closeBridges = () => {
    serverRead?.dispose();
    services?.dispose();
  };
  const unsubscribe =
    serverRead || services
      ? registry.subscribe(() => {
          if (!current()) closeBridges();
        })
      : undefined;
  const unsubscribeClose = input.services.subscribeClose((wasPrevented) => {
    if (closing || disposed) return;
    closing = true;
    // Later listeners can veto this action. Block dispatch now, but keep the original
    // draft lease and bridges if the navigator retains this route.
    if (!wasPrevented) return closeBridges();
    queueMicrotask(() => {
      if (disposed) return;
      if (wasPrevented()) closing = false;
      else closeBridges();
    });
  });
  const controller: NativePageController = {
    readServer: (operation, args, options) => {
      if (!active() || options?.signal?.aborted)
        return Promise.resolve({ ok: false, code: "cancelled", retryable: false });
      return serverRead
        ? serverRead.read(operation, args, options)
        : Promise.resolve({ ok: false, code: "unavailable", retryable: false });
    },
    service: (localId, definition, value, options) => {
      if (!active() || options?.signal?.aborted)
        return Promise.resolve({ ok: false, code: "cancelled", retryable: false });
      return services
        ? services.service(localId, definition, value, options)
        : Promise.resolve({ ok: false, code: "unavailable", retryable: false });
    },
    scope,
    get canInsertComposerToken() {
      return composerAllowed && active() && (input.composer?.canInsert ?? false);
    },
    openPage(localId, parameters) {
      if (!active()) return false;
      const next = registry
        .getSnapshot()
        .find(
          (candidate) =>
            candidate.release.pluginId === pluginId &&
            candidate.declaration.localId === localId &&
            candidate.status === "available",
        );
      if (!next) return false;
      let target: NativePageTarget;
      try {
        target = decodeNativePageTarget({
          pluginId,
          pageId: localId,
          ...scope,
          ...(parameters ? { parameters } : {}),
        });
      } catch {
        return false;
      }
      return active() && input.open(next, target);
    },
    insertComposerToken: (token) =>
      composerAllowed &&
      active() &&
      (input.composer?.canInsert ?? false) &&
      (input.composer?.insert(token) ?? false),
    back: () => {
      if (active()) input.back();
    },
  };
  return {
    controller,
    parameters,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      unsubscribeClose();
      closeBridges();
      input.composer?.dispose();
    },
  };
}
