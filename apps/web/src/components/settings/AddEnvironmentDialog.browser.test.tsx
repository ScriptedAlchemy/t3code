import { Atom, AsyncResult } from "effect/reactivity";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page } from "@rstest/browser";
import { describe, expect, it, rs } from "@rstest/core";

import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = rs.hoisted(() => ({
  connectSshEnvironment: rs.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: rs.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
}));

rs.mock(import("../../state/use-atom-command"), () => ({
  ...actualStateUseAtomCommand,
  useAtomCommand: ((command: unknown) => command) as never,
}));
rs.mock(import("~/connection/onboarding"), () => ({
  ...actualConnectionOnboarding,
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
rs.mock(import("~/state/query"), () => ({
  ...actualStateQuery,
  useEnvironmentQuery: (() => ({
    data: [],
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
rs.mock(import("~/state/environments"), () => ({
  ...actualStateEnvironments,
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
rs.mock(import("~/state/server"), () => ({
  ...actualStateServer,
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { EnvironmentId } from "@t3tools/contracts";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import * as actualStateUseAtomCommand from "../../state/use-atom-command" with {
  rstest: "importActual",
};
import * as actualConnectionOnboarding from "~/connection/onboarding" with {
  rstest: "importActual",
};
import * as actualStateQuery from "~/state/query" with { rstest: "importActual" };
import * as actualStateEnvironments from "~/state/environments" with { rstest: "importActual" };
import * as actualStateServer from "~/state/server" with { rstest: "importActual" };
import { asLocator } from "../../../test/browserActions";

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {});
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await page.getByRole("button", { name: "Add environment" }).click();
  await asLocator(sshCard()).click();
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeAttached();
  await page.getByRole("button", { name: "Add environment" }).click();
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeAttached();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await page.getByPlaceholder("PAIRCODE").fill("PAIRCODE");
    await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();

    await rs.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await asLocator(sshCard()).click();
    await page.getByPlaceholder("Search hosts or type devbox").fill("devbox");
    await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();

    await rs.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await page.getByPlaceholder("Search hosts or type devbox").fill("devbox");
    await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });
});
