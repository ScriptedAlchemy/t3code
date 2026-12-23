import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, PeerLinkError, type PeerLinkSummary } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { LinkedEnvironmentsSettings } from "./LinkedEnvironmentsSettings";
import * as actualStatePeerLinks from "~/state/peerLinks" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as effectEffect from "effect/Effect" with { rstest: "importActual" };
import * as actualStateSession from "~/state/session" with { rstest: "importActual" };
import {
  ToastProvider as actualToastProvider,
  toastManager as actualToastManager,
  AnchoredToastProvider as actualAnchoredToastProvider,
  anchoredToastManager as actualAnchoredToastManager,
  stackedThreadToast as actualStackedThreadToast,
} from "../ui/toast" with { rstest: "importActual" };
import { pressKeys } from "../../../test/browserActions";

// What the host's `peerLinks.list` answers. The CLI and agents link machines without this client.
const server = rs.hoisted(() => ({
  links: [] as Array<PeerLinkSummary>,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
  canLink: false,
  link: rs.fn(),
  toast: rs.fn(),
}));

function setup(options: { readonly canLink?: boolean } = {}) {
  server.links = [];
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
  server.canLink = options.canLink ?? false;
  server.link.mockReset();
  server.toast.mockReset();
}

rs.mock(import("~/state/peerLinks"), () => {
  const actual = actualStatePeerLinks;
  const { Atom: AtomModule } = effectReactivity;
  const EffectModule = effectEffect;
  // The real list query's options: stale-while-revalidate, revalidating only when it is built.
  const list = AtomModule.make(
    EffectModule.gen(function* () {
      server.started += 1;
      yield* EffectModule.promise(() => server.answer);
      return { links: [...server.links] };
    }).pipe(
      EffectModule.onInterrupt(() =>
        EffectModule.sync(() => {
          server.interrupted += 1;
        }),
      ),
    ),
  ).pipe(AtomModule.swr({ staleTime: 10_000, revalidateOnMount: true }));
  const allowed = AtomModule.make(true);
  const denied = AtomModule.make(false);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      list: (() => list) as never,
      link: {
        ...actual.peerLinkEnvironment.link,
        run: server.link,
        permissionAtom: () => (server.canLink ? allowed : denied),
      },
      unlink: { ...actual.peerLinkEnvironment.unlink, permissionAtom: () => denied },
    },
    useLinkableMachines: () => [],
  };
});
rs.mock(import("~/state/session"), () => ({
  ...actualStateSession,
  usePreparedConnection: () => Option.none(),
  useEnvironmentScope: () => false,
}));
rs.mock(import("../ui/toast"), () => {
  const actual = {
    ToastProvider: actualToastProvider,
    toastManager: actualToastManager,
    AnchoredToastProvider: actualAnchoredToastProvider,
    anchoredToastManager: actualAnchoredToastManager,
    stackedThreadToast: actualStackedThreadToast,
  };
  return { ...actual, toastManager: { ...actual.toastManager, add: server.toast } };
});

describe("LinkedEnvironmentsSettings", () => {
  it.each(["failure", "defect"] as const)(
    "keeps a pairing request's %s out of console and error toasts",
    async (kind) => {
      setup({ canLink: true });
      const pairingCode = "test-pairing-secret";
      const failure = new PeerLinkError({
        reason: "pairing_rejected",
        message: `The peer could not process pairingCode=${pairingCode}`,
        cause: { request: { decision: { _tag: "pairing-code", code: pairingCode } } },
      });
      server.link.mockResolvedValue(
        AsyncResult.failure(kind === "failure" ? Cause.fail(failure) : Cause.die(failure)),
      );
      using warn = rs.spyOn(console, "warn").mockImplementation(() => {});
      using error = rs.spyOn(console, "error").mockImplementation(() => {});
      const registry = AtomRegistry.make();
      using _registry = { [Symbol.dispose]: () => registry.dispose() };
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <LinkedEnvironmentsSettings
            environmentId={EnvironmentId.make("source")}
            environmentLabel="Source"
            isSearchTarget={false}
          />
        </RegistryContext.Provider>,
      );
      await screen.getByRole("button", { name: "Link", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Link an environment" });
      await dialog.getByRole("textbox", { name: "Address" }).fill("https://box.ts.net");
      await dialog.getByRole("textbox", { name: "Pairing code" }).fill(pairingCode);
      await pressKeys("{Enter}");

      expect(server.link).toHaveBeenCalledExactlyOnceWith(
        registry,
        expect.objectContaining({ input: expect.objectContaining({ pairingCode }) }),
      );
      expect(server.toast).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          title: "Could not link the environment",
          description: "Could not answer the request. Try again.",
        }),
      );
      expect(
        warn.mock.calls.filter(([message]) => String(message).startsWith("[atom-command]")),
      ).toEqual([]);
      expect(
        error.mock.calls.filter(([message]) => String(message).startsWith("[atom-command]")),
      ).toEqual([]);
    },
  );
});
