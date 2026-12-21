import { RegistryContext } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { UiViewProps } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { installUiComposition } from "~/federation/uiComposition";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";
import { environmentThreadDetails } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID as projectId,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { act, render } from "./render";
import { WorkspaceSourceActions } from "~/components/plugins/WorkspaceSourceActions";

it("withholds saved bytes outside the exact checkout, admitted registration and live filesystem grant", async () => {
  const declaration = {
    kind: "view.contribution",
    surface: "file.preview.actions",
    localId: "file-preview",
    order: 0,
  } as const;
  function release(pluginId: string) {
    return {
      format: 1,
      pluginId,
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: [declaration],
      artifacts: { web: { entry: "/test/mf-manifest.json", expose: "./ui" } },
    } as const;
  }
  const admitted = release("example/admitted");
  const unavailable = release("example/unavailable");
  const ui = createComposerUiRegistry({
    format: 1,
    plugins: [admitted, unavailable].map((release) => ({ enabled: true, release })),
  });
  const displayed = vi.fn(({ data }: UiViewProps<"file.preview.actions">) => <p>{data.text}</p>);
  const withheld = vi.fn(() => <p>Unexpected view</p>);
  for (const [release, Component] of [
    [admitted, displayed],
    [unavailable, withheld],
  ] as const) {
    ui.register(release, {
      uiPlugin: {
        ...release,
        target: "web",
        contributions: [{ ...declaration, Component }],
      },
    });
  }
  expect(ui.getSnapshot().views).toHaveLength(2);
  using _ui = { [Symbol.dispose]: installUiComposition(ui) };
  const owner = threadWithHistory("source-owner", 1);
  const threadRef = { environmentId: ENVIRONMENT_ID, threadId: owner.id };
  using _environment = installFakeEnvironment([owner], {
    featurePlugins: [
      {
        pluginId: admitted.pluginId,
        releaseId: admitted.releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        generation: "one",
        available: true,
        operations: [],
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${owner.id}`] }),
  );
  await router.load();
  await using app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(app.getByText("Answer 0 for source-owner.")).toBeVisible();
  const checkout = "/workspace/render";
  const otherCheckout = "/workspace/other";
  const path = "src/account.ts";
  const detail = environmentThreadDetails.stateAtom(threadRef);
  const original = appAtomRegistry.get(detail);
  const projection = Option.getOrThrow(original.data);
  const moveOwner = (worktreePath: string | null) =>
    appAtomRegistry.ensureNode(detail).setInitialValue({
      ...original,
      data: Option.some({ ...projection, thread: { ...projection.thread, worktreePath } }),
    });
  const at = (cwd: string) => (
    <RegistryContext value={appAtomRegistry}>
      <WorkspaceSourceActions
        threadRef={threadRef}
        projectId={projectId}
        cwd={cwd}
        savedFile={{
          relativePath: path,
          contents: cwd === checkout ? "Correct saved source" : "Other checkout",
          byteLength: cwd === checkout ? 20 : 14,
          truncated: false,
        }}
        revealLine={7}
        workspaceRevision="checkout-change"
      />
    </RegistryContext>
  );
  await using screen = await render(at(otherCheckout));
  expect(displayed).not.toHaveBeenCalled();
  expect(withheld).not.toHaveBeenCalled();

  await screen.rerender(at(checkout));
  await expect.element(screen.getByText("Correct saved source")).toBeVisible();
  expect(displayed.mock.lastCall?.[0]).toMatchObject({
    scope: { ...threadRef, projectId },
    data: {
      path,
      text: "Correct saved source",
      initialLine: 7,
      workspaceRevision: "checkout-change",
    },
  });
  expect(withheld).not.toHaveBeenCalled();

  await act(() => moveOwner(otherCheckout));
  await expect.element(screen.getByText("Correct saved source")).not.toBeInTheDocument();
  await screen.rerender(at(otherCheckout));
  await expect.element(screen.getByText("Other checkout")).not.toBeInTheDocument();
  await act(() => moveOwner(null));
  await screen.rerender(at(checkout));
  await expect.element(screen.getByText("Correct saved source")).toBeVisible();
  const session = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  const state = AsyncResult.getOrElse(appAtomRegistry.get(session), () => null);
  if (!state) throw new Error("Missing fixture session");
  // The registry outlives this test; later tests need the fixture's full grant back.
  using _session = {
    [Symbol.dispose]: () =>
      appAtomRegistry.ensureNode(session).setInitialValue(AsyncResult.success(state)),
  };
  await act(() =>
    appAtomRegistry.ensureNode(session).setInitialValue(
      AsyncResult.success({
        ...state,
        permissions: [AuthOrchestrationReadScope],
      }),
    ),
  );
  await expect.element(screen.getByText("Correct saved source")).not.toBeInTheDocument();
});

it("mounts admitted thread views in the timeline, sidebar and file preview with the owning project", async () => {
  await page.viewport(1360, 900);
  const declarations = [
    { kind: "view.contribution", surface: "timeline.message", localId: "message", order: 0 },
    { kind: "view.contribution", surface: "timeline.actions", localId: "actions", order: 1 },
    { kind: "view.contribution", surface: "sidebar.thread", localId: "sidebar", order: 2 },
    { kind: "view.contribution", surface: "file.preview", localId: "file", order: 3 },
  ] as const;
  const surfaces = declarations.map((declaration) => declaration.surface);
  function release(pluginId: string) {
    return {
      format: 1,
      pluginId,
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: declarations,
      artifacts: { web: { entry: "/test/mf-manifest.json", expose: "./ui" } },
    } as const;
  }
  const admitted = release("example/admitted");
  const unavailable = release("example/unavailable");
  const ui = createComposerUiRegistry({
    format: 1,
    plugins: [admitted, unavailable].map((release) => ({ enabled: true, release })),
  });
  const seen = vi.fn();
  for (const entry of [admitted, unavailable]) {
    ui.register(entry, {
      uiPlugin: {
        ...entry,
        target: "web",
        contributions: entry.contributions.map((declaration) => ({
          ...declaration,
          Component: (props: UiViewProps<(typeof declarations)[number]["surface"]>) => {
            seen(entry.pluginId, props);
            return (
              <i>
                {entry.pluginId} {props.surface}{" "}
                {"messageId" in props.data
                  ? props.data.messageId
                  : "title" in props.data
                    ? props.data.title
                    : props.data.text}
              </i>
            );
          },
        })),
      },
    });
  }
  using _ui = { [Symbol.dispose]: installUiComposition(ui) };
  const owner = threadWithHistory("view-owner", 1);
  using _environment = installFakeEnvironment([owner], {
    featurePlugins: [
      {
        pluginId: admitted.pluginId,
        releaseId: admitted.releaseId,
        hostApiVersion: featureHostCompatibility.hostApiVersion,
        generation: "one",
        available: true,
        operations: [],
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${owner.id}`] }),
  );
  await router.load();
  await using app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(app.getByText("Answer 0 for view-owner.")).toBeVisible();
  await expect
    .element(app.getByText("example/admitted timeline.message", { exact: false }).first())
    .toBeInTheDocument();
  await expect
    .element(app.getByText("example/admitted sidebar.thread Thread view-owner", { exact: false }))
    .toBeInTheDocument();
  const threadRef = { environmentId: ENVIRONMENT_ID, threadId: owner.id };
  await using preview = await render(
    <RegistryContext value={appAtomRegistry}>
      <WorkspaceSourceActions
        threadRef={threadRef}
        projectId={projectId}
        cwd="/workspace/render"
        savedFile={{
          relativePath: "src/view.ts",
          contents: "Saved view source",
          byteLength: 17,
          truncated: false,
        }}
        revealLine={null}
        workspaceRevision={null}
      />
    </RegistryContext>,
  );
  await expect
    .element(preview.getByText("example/admitted file.preview Saved view source"))
    .toBeVisible();
  const scope = { ...threadRef, projectId };
  for (const surface of surfaces) {
    expect(seen).toHaveBeenCalledWith(
      admitted.pluginId,
      expect.objectContaining({ surface, scope }),
    );
  }
  for (const role of ["user", "assistant"]) {
    expect(seen).toHaveBeenCalledWith(
      admitted.pluginId,
      expect.objectContaining({
        surface: "timeline.message",
        data: expect.objectContaining({ role }),
      }),
    );
  }
  expect(seen.mock.calls.some(([pluginId]) => pluginId === unavailable.pluginId)).toBe(false);
});
