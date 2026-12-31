import * as Schema from "effect/Schema";

import {
  type LinkedItemsViewData,
  decodePluginRuntimeOutbound,
  type PluginRuntimeArrangement,
  type PluginRuntimeInbound,
  type PluginRuntimeMethod,
  PluginRuntimeMethods,
  type PluginRuntimeMount,
  type PluginRuntimeOperation,
  type PluginRuntimeParams,
} from "./protocol.ts";

/** What a client does for each method. The bridge has already checked surface and scope. */
export type PluginRuntimeHandlers = {
  readonly [M in PluginRuntimeMethod]?: (
    params: PluginRuntimeParams<M>,
    signal: AbortSignal,
  ) => Promise<unknown>;
};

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
  /** The page's content height, for a host that sizes the page to its content. */
  readonly onSize?: (height: number) => void;
}) {
  const { mount, handlers, send } = input;
  const inFlight = new Map<number, AbortController>();
  let disposed = false;

  const answer = (id: number, result: unknown) => {
    if (!disposed) send({ _tag: "response", id, result });
  };

  const authorize = <M extends PluginRuntimeMethod>(method: M, params: PluginRuntimeParams<M>) => {
    if (!(PluginRuntimeMethods[method].surfaces as ReadonlyArray<string>).includes(mount.surface))
      return false;
    if (method === "feature.read") {
      const { operation } = params as PluginRuntimeParams<"feature.read">;
      return (
        mount.surface === "pull-request.code-view" &&
        mount.featureContext?.operations.some((entry) => sameOperation(entry, operation)) === true
      );
    }
    if (method === "feature.invoke") return mount.surface === "view" && mount.feature !== undefined;
    if (method === "projectCode.query")
      return mount.surface === "pull-request.code-view" && mount.canQueryProjectCode;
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
    const handle = handlers()[method];
    if (!handle || !authorize(method, params)) return answer(id, { ok: false, code: "forbidden" });
    if (inFlight.size >= MAX_IN_FLIGHT) return answer(id, { ok: false, code: "busy" });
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
          send({ _tag: "mount", mount, theme: input.theme, locale: input.locale });
          return input.onState({ status: "loading" });
        case "mounted":
          return input.onState({ status: "mounted" });
        case "failed":
          return input.onState({ status: "failed", reason: message.reason });
        case "cancel":
          inFlight.get(message.id)?.abort();
          return;
        case "arrangement":
          if (mount.surface === "view") input.onArrangement?.(message.arrangement);
          return;
        case "size":
          return input.onSize?.(message.height);
        case "request":
          return request(message.id, message.method, message.params);
      }
    },
    /** Sends a mounted view its current data. */
    update(data: LinkedItemsViewData) {
      if (!disposed && mount.surface === "view") send({ _tag: "update", data });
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
