import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { page } from "@rstest/browser";
import { describe, expect, it, rs } from "@rstest/core";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = rs.hoisted(() => ({
  link: rs.fn(async (_request: unknown): Promise<unknown> => undefined),
  pairThrough: rs.fn(async (_request: unknown): Promise<unknown> => undefined),
  through: { allowed: false },
}));

rs.mock(import("~/state/use-atom-command"), () => ({
  ...actualStateUseAtomCommand,
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "pair link through a linked environment"
      ? mocks.pairThrough
      : mocks.link) as never,
}));
rs.mock(import("~/state/peerLinks"), () => {
  const actual = actualStatePeerLinks;
  const { Atom } = effectReactivity;
  const denied = Atom.make(false);
  const allowed = Atom.make(true);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      pairLink: {
        ...actual.peerLinkEnvironment.pairLink,
        permissionAtom: () => (mocks.through.allowed ? allowed : denied),
      },
    },
    useLinkableMachines: (() => []) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
    useLinkBackOffers: (() => ({ source: null, offerFor: () => ({ kind: "none" }) })) as never,
  };
});
rs.mock(import("~/state/environments"), () => ({
  ...actualStateEnvironments,
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "nucbox" ? { environmentId, label: "nucbox" } : null) as never,
}));
rs.mock(import("~/state/session"), () => ({
  ...actualStateSession,
  usePreparedConnection: (() => Option.none()) as never,
  useEnvironmentScope: (() => false) as never,
}));

import { LinkEnvironmentDialog, type LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";
import * as actualStateUseAtomCommand from "~/state/use-atom-command" with {
  rstest: "importActual",
};
import * as actualStatePeerLinks from "~/state/peerLinks" with { rstest: "importActual" };
import * as effectReactivity from "effect/reactivity" with { rstest: "importActual" };
import * as actualStateEnvironments from "~/state/environments" with { rstest: "importActual" };
import * as actualStateSession from "~/state/session" with { rstest: "importActual" };

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

function renderDialog(prefill: Partial<LinkEnvironmentPrefill> = {}) {
  mocks.link.mockReset();
  // Settles as a cancelled link, so the dialog stays quiet once the request is seen.
  mocks.link.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  mocks.pairThrough.mockReset();
  mocks.pairThrough.mockResolvedValue(
    AsyncResult.success({
      type: "credential",
      urls: ["https://vm.other.example"],
      environmentId: vmId,
      label: "vm",
      credential: "MINTED",
    }),
  );
  mocks.through.allowed = prefill.through !== undefined;
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialog
        environmentId={sourceId}
        open
        onOpenChange={() => {}}
        prefill={{
          choice: ANOTHER_ADDRESS,
          address: "https://vm.example.ts.net",
          expected: { environmentId: vmId, label: "vm" },
          ...prefill,
        }}
      />
    </AppAtomRegistryProvider>,
  );
}

const linkInput = () =>
  (mocks.link.mock.calls[0]![0] as { readonly input: Record<string, unknown> }).input;

describe("LinkEnvironmentDialog", () => {
  it("links a map machine at its reported address only if that address answers as it", async () => {
    await using _screen = await renderDialog();

    await page.getByPlaceholder("From Sharing & access there, or t3 pair").fill("CODE");
    await page.getByRole("button", { name: "Link", exact: true }).click();

    await rs.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({
      url: "https://vm.example.ts.net",
      expectedEnvironmentId: vmId,
      expectedLabel: "vm",
    });
  });

  it("still names the map machine when its address only gains surrounding spaces", async () => {
    await using _screen = await renderDialog();

    await page.getByPlaceholder("https://box.example.ts.net").fill(" https://vm.example.ts.net ");
    await page.getByPlaceholder("From Sharing & access there, or t3 pair").fill("CODE");
    await page.getByRole("button", { name: "Link", exact: true }).click();

    await rs.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ expectedEnvironmentId: vmId });
  });

  it("links again at every address the source saved, with a code got there or through a link", async () => {
    const saved = {
      address: "https://vm.lan",
      alternateAddresses: ["https://vm.example.ts.net"],
      saved: true,
    };
    {
      await using _screen = await renderDialog(saved);
      await page.getByPlaceholder("From Sharing & access there, or t3 pair").fill("CODE");
      await page.getByRole("button", { name: "Link", exact: true }).click();
      await rs.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "CODE",
      });
    }
    {
      await using _screen = await renderDialog({ ...saved, through });
      await page.getByRole("button", { name: "Link", exact: true }).click();
      await rs.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "MINTED",
      });
    }
  });

  it("links a new link through another machine at that machine's addresses for it", async () => {
    await using _screen = await renderDialog({ through });
    await page.getByRole("button", { name: "Link", exact: true }).click();
    await rs.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(mocks.pairThrough).toHaveBeenCalledWith({
      environmentId: through.viaEnvironmentId,
      input: { environmentId: vmId, access: "approval-required" },
    });
    expect(linkInput()).toMatchObject({
      url: "https://vm.other.example",
      expectedEnvironmentId: vmId,
      pairingCode: "MINTED",
    });
    expect(linkInput()).not.toHaveProperty("alternateUrls");
  });

  it("links a typed address alone", async () => {
    await using _screen = await renderDialog();

    await page.getByPlaceholder("https://box.example.ts.net").fill("https://other.example");
    await page.getByPlaceholder("From Sharing & access there, or t3 pair").fill("CODE");
    await page.getByRole("button", { name: "Link", exact: true }).click();

    await rs.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "https://other.example" });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
  });
});
