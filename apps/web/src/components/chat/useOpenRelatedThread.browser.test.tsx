import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRef } from "react";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { childInputNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";
import { useOpenRelatedThread } from "./useOpenRelatedThread";

const state = rs.hoisted(() => ({
  shells: new Map<string, EnvironmentThreadShell>(),
  configs: new Map<string, { shellThreadFamilies: boolean }>(),
  wait: rs.fn(async () => undefined),
}));

// The banner under test shows no background work, and the real details pull in theme state.
rs.mock("./BackgroundWorkDetails", () => ({ BackgroundWorkDetails: () => null }));
rs.mock("../../hooks/useSettings", () => {
  const { DEFAULT_CLIENT_SETTINGS } = rs.requireActual<
    typeof import("@t3tools/contracts/settings")
  >("@t3tools/contracts/settings");
  return { getClientSettings: () => DEFAULT_CLIENT_SETTINGS };
});
rs.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: { kind: string; environmentId: string }) =>
      atom.kind === "config" ? state.configs.get(atom.environmentId) : { status: "live" },
  },
}));
rs.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: (environmentId: string) => ({ kind: "config", environmentId }),
  },
}));
rs.mock("../../state/shell", () => ({
  environmentShell: {
    stateValueAtom: (environmentId: string) => ({ kind: "shell", environmentId }),
  },
}));
rs.mock("../../state/entities", () => ({
  readThreadShell: (ref: ScopedThreadRef) =>
    state.shells.get(`${ref.environmentId}:${ref.threadId}`) ?? null,
  waitForThreadShell: state.wait,
}));

function Banner({ child }: { child: EnvironmentThreadShell }) {
  const environmentId = EnvironmentId.make("parent-machine");
  const routeThreadKey = "parent-machine:parent";
  const currentRouteThreadKeyRef = useRef(routeThreadKey);
  const onOpenThread = useOpenRelatedThread({
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
  });
  return (
    <ThreadNow
      attention={childInputNowItem({
        childThreadInputs: [child],
        parentAwaitingUser: false,
        onOpenThread,
      })}
      work={null}
      goal={null}
    />
  );
}

function setup(environmentId: string, approval = true) {
  state.shells.clear();
  state.configs.clear();
  state.wait.mockClear();
  const child = makeThreadFixture({
    id: ThreadId.make("child"),
    environmentId: EnvironmentId.make(environmentId),
    title: "Validate on MINI",
    hasPendingApprovals: approval,
    hasPendingUserInput: !approval,
  });
  state.shells.set(`${environmentId}:child`, child);
  state.configs.set(environmentId, { shellThreadFamilies: false });
  state.configs.set("parent-machine", { shellThreadFamilies: true });
  return child;
}

it.each(["Open approval", "Validate on MINI", "Open question"])(
  "%s opens the child on its own machine",
  async (label) => {
    const child = setup("mini", label !== "Open question");
    await using screen = await render(<Banner child={child} />, {
      router: "/parent-machine/parent",
    });
    await screen.getByRole("button", { name: label, exact: true }).click();
    await rs.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/mini/child"));
  },
);

it("keeps local child approvals on their machine", async () => {
  const child = setup("parent-machine");
  await using screen = await render(<Banner child={child} />, {
    router: "/parent-machine/parent",
  });
  await screen.getByRole("button", { name: "Open approval" }).click();
  await rs.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/parent-machine/child"),
  );
});
