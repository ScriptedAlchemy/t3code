import { createMemoryHistory } from "@tanstack/react-router";
import {
  AuthStandardClientScopes,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginPageProps, WorkspaceActionResult } from "@t3tools/plugin-api/ui";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { initializeFederatedFeaturePlugins } from "~/federation/featurePlugins";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  updateFakeThread,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { pluginPageLink } from "./pluginPageNavigation";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

const pluginId = "example/project-request-handoff";
const contribution = {
  localId: "project",
  kind: "navigation.page",
  title: "Project",
  order: 0,
} as const;

function addQuestion(thread: FakeThread, question: string) {
  const source = thread.items.at(-1)!;
  const id = RuntimeRequestId.make(question.replaceAll(" ", "-"));
  const request = {
    id,
    kind: "user_input",
    nodeId: NodeId.make(id + "-node"),
    providerTurnId: null,
    nativeRequestRef: null,
    status: "pending",
    responseCapability: { type: "not_resumable", reason: "Provider session ended" },
    createdAt: source.updatedAt,
    resolvedAt: null,
  } satisfies OrchestrationV2RuntimeRequest;
  return {
    ...thread,
    runtimeRequests: [...(thread.runtimeRequests ?? []), request],
    items: [
      ...thread.items,
      {
        type: "user_input_request",
        threadId: thread.id,
        runId: source.runId,
        nodeId: request.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        startedAt: source.updatedAt,
        completedAt: null,
        updatedAt: source.updatedAt,
        id: TurnItemId.make(id + "-item"),
        status: "waiting",
        ordinal: source.ordinal + 1,
        requestId: id,
        questions: [{ id: "next", header: "Next", question, options: [] }],
      },
    ],
  } satisfies FakeThread;
}

it.each(["present", "withdrawn"] as const)(
  "settles according to whether the exact project request is %s at focus handoff",
  async (state) => {
    const root = threadWithHistory("project-request-origin", 1);
    const earlier = addQuestion(
      { ...threadWithHistory("project-request-owner", 1), olderSettled: true },
      "Another pending question",
    );
    const owner = addQuestion(earlier, "Exact pending question");
    const requestId = owner.runtimeRequests.at(-1)!.id;
    const result =
      vi.fn<(result: WorkspaceActionResult, focusedRequestId: string | null) => void>();
    function ProjectPage({ actions }: PluginPageProps) {
      const { openRuntimeRequest } = actions ?? {};
      return (
        <button
          type="button"
          disabled={!openRuntimeRequest}
          onClick={() => {
            void openRuntimeRequest?.({
              kind: "runtime-request",
              environmentId: ENVIRONMENT_ID,
              projectId: PROJECT_ID,
              threadId: owner.id,
              requestId,
            }).then((value) =>
              result(
                value,
                document.activeElement?.getAttribute("data-runtime-request-id") ?? null,
              ),
            );
          }}
        >
          Open exact request
        </button>
      );
    }

    const installation = await initializeFederatedFeaturePlugins(
      undefined,
      {
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              format: 29,
              pluginId,
              releaseId: "v1",
              ...featureHostCompatibility,
              operations: [],
              contributions: [contribution],
              projectWorkers: [{ localId: "reader", version: 1, evidence: { version: "2" } }],
              artifacts: {
                node: {
                  entry: "file:///plugins/project-request/mf-manifest.json",
                  expose: "./feature",
                },
                web: { entry: "/federation/project-request/mf-manifest.json", expose: "./ui" },
              },
            },
          },
        ],
      },
      async (release) => ({
        uiPlugin: {
          ...release,
          target: "web",
          contributions: [{ ...contribution, Component: ProjectPage }],
        },
      }),
    );
    using _installation = { [Symbol.dispose]: installation.dispose };
    using _environment = installFakeEnvironment([root, owner], {
      featurePlugins: [
        {
          pluginId,
          releaseId: "v1",
          hostApiVersion: featureHostCompatibility.hostApiVersion,
          operations: [],
          available: true,
          generation: "test-generation",
        },
      ],
    });
    using _membership = answerRpc(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, () =>
      Effect.succeed({ [owner.id]: { title: owner.title, projectId: PROJECT_ID } }),
    );
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${root.id}`] }),
    );
    await router.load();
    using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
    // AppRoot mounts the fixture's router and its I18nProvider.
    await using screen = await render(<AppRoot router={router} />, {
      router: false,
      locale: false,
    });
    await expect.element(screen.getByText(`${root.id}: question 0`)).toBeVisible();
    await act(() =>
      router.navigate(
        pluginPageLink(
          { id: pluginId + "/project", kind: "navigation.page" },
          {
            environmentId: ENVIRONMENT_ID,
            projectId: PROJECT_ID,
          },
        ),
      ),
    );
    const origin = router.state.location.href;
    const destination = `/${ENVIRONMENT_ID}/${owner.id}`;
    const open = screen.getByRole("button", { name: "Open exact request" });
    await expect.element(open).toBeEnabled();
    using _withdraw = {
      [Symbol.dispose]: router.subscribe("onBeforeLoad", ({ toLocation }) => {
        if (state === "withdrawn" && toLocation.pathname === destination) updateFakeThread(earlier);
      }),
    };
    const focusedRequests: string[] = [];
    const rememberRequestFocus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement)) return;
      const id = event.target.getAttribute("data-runtime-request-id");
      if (id) focusedRequests.push(id);
    };
    document.addEventListener("focusin", rememberRequestFocus);
    using _requestFocus = {
      [Symbol.dispose]: () => document.removeEventListener("focusin", rememberRequestFocus),
    };
    await act(() => (open.element() as HTMLElement).focus());
    await userEvent.keyboard("{Enter}");
    if (state === "present") {
      await vi.waitFor(() =>
        expect(result).toHaveBeenCalledExactlyOnceWith({ status: "completed" }, requestId),
      );
      await act(() => router.history.back());
    } else {
      await vi.waitFor(() =>
        expect(result).toHaveBeenCalledExactlyOnceWith(
          { status: "refused", reason: "unavailable" },
          null,
        ),
      );
    }
    await expect.element(open).toBeEnabled();
    expect(focusedRequests).toEqual(state === "present" ? [requestId] : []);
    expect(router.state.location.href).toBe(origin);
    expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
  },
);

it("withholds the exact project request action without read permission", async () => {
  const root = threadWithHistory("permission-origin", 1);
  const owner = addQuestion(threadWithHistory("permission-owner", 1), "Denied question");
  const requestId = owner.runtimeRequests.at(-1)!.id;
  let allowed = true;
  const membership = vi.fn();
  function ProjectPage({ actions }: PluginPageProps) {
    const { openRuntimeRequest } = actions ?? {};
    return (
      <button
        type="button"
        disabled={!openRuntimeRequest}
        onClick={() => {
          void openRuntimeRequest?.({
            kind: "runtime-request",
            environmentId: ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            threadId: owner.id,
            requestId,
          });
        }}
      >
        Open exact request
      </button>
    );
  }

  const installation = await initializeFederatedFeaturePlugins(
    undefined,
    {
      format: 1,
      plugins: [
        {
          enabled: true,
          release: {
            format: 29,
            pluginId,
            releaseId: "v1",
            ...featureHostCompatibility,
            operations: [],
            contributions: [contribution],
            projectWorkers: [{ localId: "reader", version: 1, evidence: { version: "2" } }],
            artifacts: {
              node: {
                entry: "file:///plugins/project-request/mf-manifest.json",
                expose: "./feature",
              },
              web: { entry: "/federation/project-request/mf-manifest.json", expose: "./ui" },
            },
          },
        },
      ],
    },
    async (release) => ({
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [{ ...contribution, Component: ProjectPage }],
      },
    }),
  );
  using _installation = { [Symbol.dispose]: installation.dispose };
  using _environment = installFakeEnvironment([root, owner], {
    sessionScopes: () => (allowed ? AuthStandardClientScopes : []),
    featurePlugins: [
      {
        pluginId,
        releaseId: "v1",
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        operations: [],
        available: true,
        generation: "test-generation",
      },
    ],
  });
  using _membership = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata,
    (input: { threadIds: ReadonlyArray<string> }) => {
      membership(input);
      return Effect.succeed({ [owner.id]: { title: owner.title, projectId: PROJECT_ID } });
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${root.id}`] }),
  );
  await router.load();
  using _focus = { [Symbol.dispose]: startWorkspaceFocus(router) };
  await using screen = await render(<AppRoot router={router} />, {
    router: false,
    locale: false,
  });
  await act(() =>
    router.navigate(
      pluginPageLink(
        { id: pluginId + "/project", kind: "navigation.page" },
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
      ),
    ),
  );
  const open = screen.getByRole("button", { name: "Open exact request" });
  await expect.element(open).toBeEnabled();
  allowed = false;
  await act(() => appAtomRegistry.refresh(environmentSession.sessionStateAtom(ENVIRONMENT_ID)));
  await expect.element(open).toBeDisabled();
  expect(membership.mock.calls.some(([input]) => input.threadIds.includes(owner.id))).toBe(false);
  expect(dispatchedCommands().some(({ type }) => type === "runtime-request.respond")).toBe(false);
});
