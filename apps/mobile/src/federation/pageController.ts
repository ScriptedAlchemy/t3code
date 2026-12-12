import { createNativeServiceSession } from "@t3tools/client-runtime/native-feature-services";
import type { ClientServiceContainer } from "@t3tools/client-runtime/client-feature-services";
import type { NativePageController } from "@t3tools/plugin-api/native";
import type { NativePageEntry, NativePluginRegistry } from "@t3tools/plugin-api/native-registry";
import {
  decodeNativePageTarget,
  NATIVE_SERVER_READ_CAPABILITY,
  type NativeComposerToken,
  type NativePageTarget,
} from "@t3tools/plugin-api/native-release";

export function createNativePageSession(input: {
  readonly entry: NativePageEntry;
  readonly target: NativePageTarget;
  readonly registry: NativePluginRegistry;
  readonly services?: Promise<ClientServiceContainer | undefined>;
  readonly bindServerRead?: (
    scope: NativePageController["scope"],
    release: NativePageEntry["release"],
    isCurrent: () => boolean,
  ) => {
    readonly read: NativePageController["readServer"];
    readonly dispose: () => void;
  };
  readonly isCurrent: () => boolean;
  readonly open: (entry: NativePageEntry, target: NativePageTarget) => boolean;
  readonly back: () => void;
  readonly composer: {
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
  let disposed = false;
  Object.freeze(scope);
  const active = () => !disposed && input.isCurrent() && registry.getSnapshot().includes(entry);
  const serverRead = entry.release.requiredCapabilities.includes(NATIVE_SERVER_READ_CAPABILITY)
    ? input.bindServerRead?.(scope, entry.release, active)
    : undefined;
  const unsubscribe = serverRead
    ? registry.subscribe(() => {
        if (!active()) serverRead.dispose();
      })
    : undefined;
  const services = createNativeServiceSession({
    pluginId,
    scope,
    container: input.services ?? Promise.resolve(undefined),
    isCurrent: active,
  });
  const controller: NativePageController = {
    service: services.service,
    readServer: (operation, args, options) => {
      if (!active() || options?.signal?.aborted)
        return Promise.resolve({ ok: false, code: "cancelled", retryable: false });
      return serverRead
        ? serverRead.read(operation, args, options)
        : Promise.resolve({ ok: false, code: "unavailable", retryable: false });
    },
    scope,
    get canInsertComposerToken() {
      return active() && input.composer.canInsert;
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
      return input.open(next, target);
    },
    insertComposerToken: (token) =>
      active() && input.composer.canInsert && input.composer.insert(token),
    back: () => {
      if (active()) {
        serverRead?.dispose();
        input.back();
      }
    },
  };
  return {
    controller,
    parameters,
    closeServerRead: () => serverRead?.dispose(),
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      serverRead?.dispose();
      services.dispose();
      input.composer.dispose();
    },
  };
}
