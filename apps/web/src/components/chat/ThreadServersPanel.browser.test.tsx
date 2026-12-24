import { EnvironmentId, ThreadId, type DiscoveredLocalServer } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const shell = rs.hoisted(() => ({ openExternal: rs.fn(async (_url: string) => undefined) }));

rs.mock("~/env", () => ({ isElectron: true }));
rs.mock(import("../../state/portForwards"), () => ({
  ...rs.requireActual<typeof import("../../state/portForwards")>("../../state/portForwards"),
  canForwardPorts: () => true,
  useForwardLocality: () => "remote" as const,
  usePortForwards: () => [],
  forwardPort: (async (environmentId: string, remotePort: number) => ({
    environmentId,
    remotePort,
    localPort: 45000,
  })) as never,
}));
rs.mock(import("../../state/session"), () => ({
  ...rs.requireActual<typeof import("../../state/session")>("../../state/session"),
  useEnvironmentScope: () => true,
}));
rs.mock(import("../../state/environments"), () => ({
  ...rs.requireActual<typeof import("../../state/environments")>("../../state/environments"),
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: null,
  })) as never,
}));
rs.mock(import("../../localApi"), () => ({
  ...rs.requireActual<typeof import("../../localApi")>("../../localApi"),
  readLocalApi: (() => ({ shell })) as never,
}));

rs.mock(import("../../portDiscoveryState"), () => ({
  ...rs.requireActual<typeof import("../../portDiscoveryState")>("../../portDiscoveryState"),
  useThreadDiscoveredPorts: () =>
    Array.from(
      { length: 10 },
      (_, index) =>
        ({
          pid: index,
          port: 3000 + index,
          url: `http://localhost:${3000 + index}`,
          terminal: null,
          processName: "node",
        }) as DiscoveredLocalServer,
    ),
}));

import { render } from "../../../test/render";
import { ThreadServersPanel } from "./ThreadServersPanel";

const panel = (threadId: string) => (
  <ThreadServersPanel
    environmentId={EnvironmentId.make("env")}
    threadId={ThreadId.make(threadId)}
  />
);

it("opens a remote server in the system browser through the forward a modified click starts", async () => {
  shell.openExternal.mockClear();
  await using _screen = await render(panel("a"));
  await page.getByText("localhost:3000", { exact: true }).click({ modifiers: ["ControlOrMeta"] });
  await rs.waitFor(() =>
    expect(shell.openExternal).toHaveBeenCalledWith("http://localhost:45000/"),
  );
});
