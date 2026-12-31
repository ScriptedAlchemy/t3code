import * as Schema from "effect/Schema";

import { commandMayCall, takesCommandResult } from "./commandRules.ts";
import {
  isPluginRuntimeComposerMethod,
  type LinkedItemsViewData,
  decodePluginRuntimeOutbound,
  type PluginRuntimeArrangement,
  type PluginRuntimeComposerMethod,
  type PluginRuntimeInbound,
  type PluginRuntimeMethod,
  PluginRuntimeMethods,
  type PluginRuntimeMount,
  type PluginRuntimeOperation,
  type PluginRuntimeParams,
  type SettingsPageMount,
  type SidebarCollectionRuntimeInput,
  type SidebarCollectionRuntimeResult,
} from "./protocol.ts";
import { opensOwnPluginPage, settingsPageMayWrite } from "./settingsPageRules.ts";

/**
 * What a client does for each method its surface may call. The bridge has already checked surface
 * and scope, and answers `unavailable` for a method the client does not handle.
 */
export type PluginRuntimeHandlers = {
  readonly [M in Exclude<PluginRuntimeMethod, PluginRuntimeComposerMethod>]?: (
    params: PluginRuntimeParams<M>,
    signal: AbortSignal,
  ) => Promise<unknown>;
};

/** Edits to the composer a command mount names; each answers whether the composer took it. */
export type PluginRuntimeComposerHandlers = {
  readonly [M in PluginRuntimeComposerMethod]: (
    params: PluginRuntimeParams<M>,
  ) => boolean | Promise<boolean>;
};

export type PluginRuntimeCommandResult = "completed" | "unavailable" | "changed" | "failed";

export type PluginRuntimeHostState =
  | { readonly status: "loading" }
  | { readonly status: "mounted" }
  | {
      readonly status: "failed";
      readonly reason: "unavailable" | "incompatible" | "load-failed" | "crashed";
    };

/** Bounds the work one page can hold open on the host at once. */
const MAX_IN_FLIGHT = 32;

const sameOperation = (a: PluginRuntimeOperation, b: PluginRuntimeOperation) =>
  a.pluginId === b.pluginId &&
  a.releaseId === b.releaseId &&
  a.hostApiVersion === b.hostApiVersion &&
  a.localId === b.localId &&
  a.version === b.version &&
  a.scope === b.scope;

const decoders = Object.fromEntries(
  Object.entries(PluginRuntimeMethods).map(([method, { params }]) => [
    method,
    Schema.decodeUnknownSync(params as Schema.Codec<unknown>, { onExcessProperty: "error" }),
  ]),
) as { readonly [M in PluginRuntimeMethod]: (input: unknown) => PluginRuntimeParams<M> };

/**
 * One mounted runtime page. Feed it every message the page posts; it answers through `send`.
 * Requests are refused unless the mounted surface may make them, and `dispose` cancels all work.
 */
export function createPluginRuntimeHost(input: {
  readonly mount: PluginRuntimeMount;
  readonly theme: "light" | "dark";
  readonly locale: string;
  /** Read per request, so answers use the client's latest data. */
  readonly handlers: () => PluginRuntimeHandlers;
  readonly send: (message: PluginRuntimeInbound) => void;
  readonly onState: (state: PluginRuntimeHostState) => void;
  /** A view mount's arrangement of the host's rows, or null when no plugin arranges them. */
  readonly onArrangement?: (arrangement: PluginRuntimeArrangement | null) => void;
  /** A sidebar collection page's answer; the host checks its revision before applying it. */
  readonly onCollection?: (result: SidebarCollectionRuntimeResult) => void;
  /** The page's content height, for a host that sizes the page to its content. */
  readonly onSize?: (height: number) => void;
  /** A command mount's composer edits, read per request. Without it composer calls are refused. */
  readonly composer?: () => PluginRuntimeComposerHandlers;
  /** A command mount's result, reported once. */
  readonly onCommandResult?: (result: PluginRuntimeCommandResult) => void;
}) {
  const { mount, handlers, send } = input;
  // Only the linked-items view takes new rows and arranges the host's; file actions remount.
  const isLinkedItems = mount.surface === "view" && mount.view === "thread.linked-items";
  const inFlight = new Map<number, AbortController>();
  let disposed = false;
  let commandSettled = false;
  // A settings page opens with the values that apply when its page is ready, not when it was made.
  let latest = mount;
  let ready = false;

  const answer = (id: number, result: unknown) => {
    if (!disposed) send({ _tag: "response", id, result });
  };

  const authorize = <M extends PluginRuntimeMethod>(method: M, params: PluginRuntimeParams<M>) => {
    if (!(PluginRuntimeMethods[method].surfaces as ReadonlyArray<string>).includes(mount.surface))
      return false;
    // A page opens only its own plugin's pages; the client still checks the page is active.
    if (method === "page.open") {
      const { pageId } = params as PluginRuntimeParams<"page.open">;
      return (
        (mount.surface === "navigation.page" || mount.surface === "settings.page") &&
        opensOwnPluginPage(mount.contributionId, pageId)
      );
    }
    if (mount.surface === "navigation.page") return false;
    if (method === "feature.read") {
      const { operation } = params as PluginRuntimeParams<"feature.read">;
      return (
        mount.surface === "pull-request.code-view" &&
        mount.featureContext?.operations.some((entry) => sameOperation(entry, operation)) === true
      );
    }
    if (method === "feature.invoke")
      return (
        (mount.surface === "view" || mount.surface === "settings.page") &&
        mount.feature !== undefined
      );
    if (method === "projectCode.query")
      return mount.surface === "pull-request.code-view" && mount.canQueryProjectCode;
    if (method === "settings.set" || method === "settings.reset") {
      const { fieldId } = params as PluginRuntimeParams<"settings.reset">;
      return mount.surface === "settings.page" && settingsPageMayWrite(mount, fieldId);
    }
    if (isPluginRuntimeComposerMethod(method)) {
      if (mount.surface !== "command" || input.composer === undefined) return false;
      return commandMayCall(mount, method, commandSettled);
    }
    return true;
  };

  const request = <M extends PluginRuntimeMethod>(id: number, method: M, raw: unknown) => {
    if (inFlight.has(id)) return;
    let params: PluginRuntimeParams<M>;
    try {
      params = decoders[method](raw);
    } catch {
      return answer(id, { ok: false, code: "invalid-input" });
    }
    if (!authorize(method, params)) return answer(id, { ok: false, code: "forbidden" });
    if (inFlight.size >= MAX_IN_FLIGHT) return answer(id, { ok: false, code: "busy" });
    if (isPluginRuntimeComposerMethod(method)) {
      // Composer edits apply in the order the page sent them, so they never wait on other work. A
      // new turn settles later; disposing the page drops its answer.
      let applied: boolean | Promise<boolean>;
      try {
        applied = input.composer!()[method](params as never);
      } catch {
        applied = false;
      }
      const settle = (ok: boolean) =>
        answer(id, ok ? { ok: true } : { ok: false, code: "refused" });
      if (typeof applied === "boolean") return settle(applied);
      applied.then(settle, () => settle(false));
      return;
    }
    const handle = handlers()[method as Exclude<M, PluginRuntimeComposerMethod>] as
      | ((params: PluginRuntimeParams<M>, signal: AbortSignal) => Promise<unknown>)
      | undefined;
    if (!handle) return answer(id, { ok: false, code: "unavailable" });
    const controller = new AbortController();
    inFlight.set(id, controller);
    handle(params, controller.signal).then(
      (result) => {
        inFlight.delete(id);
        answer(id, controller.signal.aborted ? { ok: false, code: "cancelled" } : result);
      },
      () => {
        inFlight.delete(id);
        answer(id, { ok: false, code: controller.signal.aborted ? "cancelled" : "unavailable" });
      },
    );
  };

  return {
    receive(raw: string) {
      if (disposed) return;
      const message = decodePluginRuntimeOutbound(raw);
      if (message === null) return;
      switch (message._tag) {
        case "ready":
          ready = true;
          send({ _tag: "mount", mount: latest, theme: input.theme, locale: input.locale });
          return input.onState({ status: "loading" });
        case "mounted":
          return input.onState({ status: "mounted" });
        case "failed":
          return input.onState({ status: "failed", reason: message.reason });
        case "cancel":
          inFlight.get(message.id)?.abort();
          return;
        case "arrangement":
          if (isLinkedItems) input.onArrangement?.(message.arrangement);
          return;
        case "collection":
          if (mount.surface === "sidebar.collection") input.onCollection?.(message.result);
          return;
        case "size":
          return input.onSize?.(message.height);
        case "commandResult":
          if (mount.surface !== "command" || !takesCommandResult(commandSettled)) return;
          commandSettled = true;
          return input.onCommandResult?.(message.result);
        case "request":
          return request(message.id, message.method, message.params);
      }
    },
    /** Sends a mounted view its current data. */
    update(data: LinkedItemsViewData) {
      if (!disposed && isLinkedItems) send({ _tag: "update", data });
    },
    /** Sends a mounted settings page what now applies, after a save from this client or another. */
    settings(values: SettingsPageMount["values"]) {
      if (disposed || latest.surface !== "settings.page") return;
      latest = { ...latest, values };
      if (ready) send({ _tag: "settings", values });
    },
    /** Sends a mounted sidebar collection page the threads of a new revision. */
    updateCollection(collection: SidebarCollectionRuntimeInput) {
      if (!disposed && mount.surface === "sidebar.collection")
        send({ _tag: "collection", input: collection });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
    },
  };
}

export type PluginRuntimeHost = ReturnType<typeof createPluginRuntimeHost>;

/**
 * How far the host pads the runtime page's native frame: clear of a bar above, and of the keyboard
 * or else the bottom safe area. The page pads its own sides by `env(safe-area-inset-*)`; screen-wide
 * insets would also pad a split view's detail column, which never reaches the notch.
 */
export function pluginRuntimeFrameInsets(input: {
  readonly barOverlap: number;
  readonly bottomInset: number;
  readonly keyboardHeight: number;
}): { readonly paddingTop: number; readonly paddingBottom: number } {
  return {
    paddingTop: input.barOverlap,
    paddingBottom: Math.max(input.bottomInset, input.keyboardHeight),
  };
}
