import {
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
} from "@t3tools/contracts";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { UiPlugin } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";

import { installUiComposition } from "../../federation/uiComposition";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { act, render } from "../../../test/render";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { usePluginSearch } from "./usePluginSearch";

const closed = Deferred.makeUnsafe<never, ConnectionTransientError>();
const reopen = Deferred.makeUnsafe<void>();

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    let attempts = 0;
    const driver: FakeDriver = {
      ...fakeDriver,
      connect: (entry) =>
        Effect.gen(function* () {
          const first = attempts++ === 0;
          if (!first) yield* Deferred.await(reopen);
          const lease = yield* fakeDriver.connect(entry);
          return {
            ...lease,
            session: { ...lease.session, closed: first ? Deferred.await(closed) : Effect.never },
          };
        }),
    };
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, driver) };
  },
);

const release: UiPluginRelease = {
  format: 1,
  pluginId: "t3/search-reconnect",
  releaseId: "search-reconnect-v1",
  hostApiVersion: "1",
  reactVersion: reactPackageJson.version,
  artifacts: { web: { entry: "/federation/search-reconnect/mf-manifest.json", expose: "./ui" } },
  contributions: [{ kind: "search.source", localId: "lookup", order: 0 }],
};

const operation = defineFeatureOperation({
  localId: "lookup",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({ keys: Schema.Array(Schema.String) }),
  error: Schema.Never,
});

const uiPlugin: UiPlugin = {
  pluginId: release.pluginId,
  releaseId: release.releaseId,
  hostApiVersion: release.hostApiVersion,
  target: "web",
  contributions: [
    {
      kind: "search.source",
      localId: "lookup",
      search: async ({ query, cursor, invoke }) => {
        if (query !== "lookup") return { results: [] };
        const response = await invoke(operation, {});
        if (!response.ok) return { results: [] };
        // The second page stays in flight behind the first, so a reconnect can strand it.
        const keys = response.value.keys;
        return {
          results: keys.map((key) => ({
            id: key,
            title: `Lookup ${key}`,
            destination: { pageId: "t3/search-reconnect/details", resultKey: key },
          })),
          ...(cursor ? {} : { nextCursor: "next" }),
        };
      },
    },
  ],
} satisfies UiPlugin;

function Probe({ scope }: { readonly scope: Parameters<typeof usePluginSearch>[1] }) {
  const results = usePluginSearch("lookup", scope);
  return <output data-testid="results">{results.map((item) => item.title).join("|")}</output>;
}

it("hides a prior session's search batch on reconnect and never publishes its held reply", async () => {
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, { uiPlugin });
  using _composition = { [Symbol.dispose]: installUiComposition(registry) };
  using _environment = installFakeEnvironment([], {
    featurePlugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        available: true,
        generation: "search-live",
        operations: [],
        projectOperations: [{ localId: "lookup", version: "1", scope: "project", access: "read" }],
      },
    ],
  });
  const held: Deferred.Deferred<PluginOperationResult>[] = [];
  const received: PluginOperationInput[] = [];
  using _backend = answerRpc(WS_METHODS.pluginsInvoke, (request: PluginOperationInput) => {
    received.push(request);
    const reply = Deferred.makeUnsafe<PluginOperationResult>();
    held.push(reply);
    return Deferred.await(reply);
  });
  const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };
  await using screen = await render(
    <AppAtomRegistryProvider>
      <Probe scope={scope} />
    </AppAtomRegistryProvider>,
    { router: false },
  );
  const results = screen.getByTestId("results");

  await vi.waitFor(() => expect(received).toHaveLength(1));
  // A published batch belongs to the session that produced it.
  Deferred.doneUnsafe(
    held[0]!,
    Effect.succeed({
      requestId: received[0]!.requestId,
      value: { keys: ["fact:one", "symbol:two"] },
    }),
  );
  await expect.element(results).toHaveTextContent("Lookup fact:one|Lookup symbol:two");
  // The source's next page is still waiting when the session is replaced.
  await vi.waitFor(() => expect(received).toHaveLength(2));
  Deferred.doneUnsafe(
    closed,
    Effect.fail(new ConnectionTransientError({ reason: "transport", detail: "Disconnected" })),
  );
  await expect.poll(() => results.element().textContent).toBe("");
  Deferred.doneUnsafe(reopen, Effect.void);
  await vi.waitFor(() => expect(received).toHaveLength(3));
  expect(received[2]!.scope).toEqual({ type: "project", ...scope });
  Deferred.doneUnsafe(
    held[2]!,
    Effect.succeed({ requestId: received[2]!.requestId, value: { keys: ["fresh"] } }),
  );
  await expect.element(results).toHaveTextContent("Lookup fresh");
  Deferred.doneUnsafe(
    held[1]!,
    Effect.succeed({ requestId: received[1]!.requestId, value: { keys: ["late"] } }),
  );
  await act(() => Promise.resolve());
  expect(results.element().textContent).toBe("Lookup fresh");
});
