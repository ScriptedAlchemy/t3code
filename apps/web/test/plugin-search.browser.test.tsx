import { createMemoryHistory } from "@tanstack/react-router";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import type { PluginOperationInput, PluginOperationResult } from "@t3tools/contracts/plugins";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginPageProps, PluginSearchRequest } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it } from "@rstest/core";
import { page } from "@rstest/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import { openCommandPalette } from "~/commandPaletteBus";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  installFakeEnvironment,
  type OpenSession,
} from "./fakeEnvironment";
import { act, render } from "./render";
import { accessibleName } from "./browserActions";
import { within } from "@testing-library/dom";

const details = {
  kind: "navigation.page",
  title: "Index entry",
  localId: "details",
  order: 0,
} as const;
const source = { kind: "search.source", localId: "index", order: 1 } as const;
const release = {
  format: 1,
  pluginId: "example/project-index",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [details, source],
  artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
} as const;
const pageId = `${release.pluginId}/${details.localId}`;
const declaration = { localId: "index", scope: "project", access: "read", version: "1" } as const;
const readIndex = defineFeatureOperation({
  ...declaration,
  input: Schema.Struct({}),
  output: Schema.Struct({ keys: Schema.Array(Schema.String) }),
  error: Schema.Never,
});
const scope = { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID };

/** A project page with no thread, its palette search source, and the app around them. */
async function openProjectIndex(
  stack: AsyncDisposableStack,
  invoke: (input: PluginOperationInput) => Effect.Effect<PluginOperationResult>,
  openSession?: OpenSession,
) {
  stack.use(
    installFakeEnvironment([], {
      ...(openSession && { openSession }),
      featurePlugins: [
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          hostApiVersion: featureHostCompatibility.hostApiVersion,
          generation: "active",
          available: true,
          operations: [declaration],
        },
      ],
    }),
  );
  const calls: PluginOperationInput[] = [];
  stack.use(
    answerRpc(WS_METHODS.pluginsInvoke, (input: PluginOperationInput) => {
      calls.push(input);
      return invoke(input);
    }),
  );
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  function Entry(props: PluginPageProps) {
    return <output data-testid="index-entry">{props.resultKey ?? ""}</output>;
  }
  // The second page waits behind the first, so a dropped session can strand it.
  const search = async ({ invoke, query, cursor }: PluginSearchRequest) => {
    if (!query.startsWith("lookup")) return { results: [] };
    const response = await invoke(readIndex, {});
    if (!response.ok) return { results: [] };
    return {
      results: response.value.keys.map((key) => ({
        id: key,
        title: key,
        destination: { pageId, resultKey: key },
      })),
      ...(cursor ? {} : { nextCursor: "next" }),
    };
  };
  registry.register(release, {
    uiPlugin: {
      ...release,
      target: "web",
      contributions: [
        { ...details, Component: Entry },
        { ...source, search },
      ],
    },
  });
  stack.defer(installUiComposition(registry));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const location = `/extensions/${pageId}?${new URLSearchParams(scope).toString()}`;
  const router = getRouter(createMemoryHistory({ initialEntries: [location] }));
  await router.load();
  const screen = stack.use(
    await render(<AppRoot router={router} />, {
      container: Object.assign(document.createElement("div"), { id: "root" }),
      // AppRoot owns the application router.
      router: false,
    }),
  );
  const entry = screen.getByTestId("index-entry");
  await expect.element(entry).toBeAttached();
  return { calls, entry, router };
}

it("opens both project index results from a project with no threads", async () => {
  await using stack = new AsyncDisposableStack();
  const keys = ["lookup:alpha", "lookup:beta"] as const;
  const { calls, entry, router } = await openProjectIndex(stack, (input) =>
    Effect.succeed({
      requestId: input.requestId,
      value: { keys: calls.length === 1 ? keys : [] },
    }),
  );
  for (const key of keys) {
    openCommandPalette({ query: "lookup" });
    await expect.element(page.getByRole("option", { name: keys[0] })).toBeVisible();
    await expect.element(page.getByRole("option", { name: keys[1] })).toBeVisible();
    await page.getByRole("option", { name: key }).click();
    await expect.element(entry).toContainText(key);
    expect(router.state.location.pathname).toBe(`/extensions/${pageId}`);
    expect(router.state.location.search).toEqual({ ...scope, resultKey: key });
    // Each palette query reads only through the project scope: there is no thread to name.
    for (const call of calls) expect(call.scope).toEqual({ type: "project", ...scope });
    calls.length = 0;
  }
  expect(dispatchedCommands().filter((command) => command.type === "thread.create")).toEqual([]);
});

it("withholds a dropped session's held reply and shows the reconnected session's results", async () => {
  await using stack = new AsyncDisposableStack();
  const reopen = Deferred.makeUnsafe<void>();
  let dropped = false;
  const held: Deferred.Deferred<PluginOperationResult>[] = [];
  const { calls } = await openProjectIndex(
    stack,
    () => {
      const reply = Deferred.makeUnsafe<PluginOperationResult>();
      held.push(reply);
      return Deferred.await(reply);
    },
    (session) => (dropped ? Deferred.await(reopen) : Effect.void).pipe(Effect.as(session)),
  );
  const answer = (index: number, keys: readonly string[]) =>
    Deferred.doneUnsafe(
      held[index]!,
      Effect.succeed({ requestId: calls[index]!.requestId, value: { keys } }),
    );
  openCommandPalette({ query: "lookup" });
  await expect.poll(() => calls.length).toBe(1);
  answer(0, ["lookup:first"]);
  const first = page.getByRole("option", { name: "lookup:first" });
  await expect.element(first).toBeVisible();
  // The source's next page is still waiting on the server when the session drops.
  await expect.poll(() => calls.length).toBe(2);
  dropped = true;
  dropConnection(new ConnectionTransientError({ reason: "transport", detail: "Disconnected" }));
  await expect.element(first).not.toBeAttached();
  Deferred.doneUnsafe(reopen, Effect.void);
  await expect.poll(() => calls.length).toBe(3);
  expect(calls[2]!.scope).toEqual({ type: "project", ...scope });
  answer(2, ["lookup:fresh"]);
  const fresh = page.getByRole("option", { name: "lookup:fresh" });
  await expect.element(fresh).toBeVisible();
  // The prior session's reply lands only after the reconnected search has published.
  answer(1, ["lookup:stale"]);
  await act(() => Promise.resolve());
  expect(
    within(document.body).queryAllByRole("option", { name: accessibleName("lookup:stale", false) }),
  ).toEqual([]);
  expect(
    within(document.body).queryAllByRole("option", { name: accessibleName("lookup:first", false) }),
  ).toEqual([]);
  await expect.element(fresh).toBeVisible();
  expect(dispatchedCommands().filter((command) => command.type === "thread.create")).toEqual([]);
});
