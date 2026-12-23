import { EnvironmentId, ThreadId, type DiscoveredLocalServer } from "@t3tools/contracts";
import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const shell = rs.hoisted(() => ({ openExternal: rs.fn(async (_url: string) => undefined) }));

rs.mock("~/env", () => ({ isElectron: true }));
rs.mock(import("../../state/portForwards"), () => ({
  ...actualStatePortForwards,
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
  ...actualStateSession,
  useEnvironmentScope: () => true,
}));
rs.mock(import("../../state/environments"), () => ({
  ...actualStateEnvironments,
  useEnvironment: (() => ({
    connection: { phase: "connected" },
    entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
    serverConfig: null,
  })) as never,
}));
rs.mock(import("../../localApi"), () => ({
  ...actualLocalApi,
  readLocalApi: (() => ({ shell })) as never,
}));

rs.mock(import("../../portDiscoveryState"), () => ({
  ...actualPortDiscoveryState,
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
import * as actualStatePortForwards from "../../state/portForwards" with { rstest: "importActual" };
import * as actualStateSession from "../../state/session" with { rstest: "importActual" };
import * as actualStateEnvironments from "../../state/environments" with { rstest: "importActual" };
import * as actualLocalApi from "../../localApi" with { rstest: "importActual" };
import * as actualPortDiscoveryState from "../../portDiscoveryState" with {
  rstest: "importActual",
};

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
