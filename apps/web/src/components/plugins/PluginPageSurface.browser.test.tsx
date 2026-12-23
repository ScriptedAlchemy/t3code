import { useLocation, type RouterHistory } from "@tanstack/react-router";
import type { PluginPageProps } from "@t3tools/plugin-api/ui";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import type { HostFeatureScope } from "../../federation/featureClient";
import { installUiComposition } from "../../federation/uiComposition";
import { pluginPageLink, validatePluginPageSearch } from "./pluginPageNavigation";
import { PluginPageSurface } from "./PluginPageSurface";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- project travel depends on connection state; this suite exercises same-release page navigation through the real registry and router.
vi.mock("./useProjectNavigation", () => ({
  useProjectNavigation: () => ({
    projectNavigation: undefined,
    admitProject: () => ({ status: "refused", reason: "scope-mismatch" }),
  }),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- observe the provider's scope without starting the connection runtime.
vi.mock("../../federation/featureClient", () => ({
  HostFeatureClientProvider: ({
    scope,
    children,
  }: {
    scope: HostFeatureScope;
    children: ReactNode;
  }) => (
    <div data-testid="feature-client" data-scope={JSON.stringify(scope)}>
      {children}
    </div>
  ),
}));

const overviewId = "example/plugin/overview";
const detailsId = "example/plugin/details";
const extensionsPrefix = "/extensions/";
const projectScope = Object.freeze({ environmentId: "env-1", projectId: "proj-1" });
const projectSearch = "?environmentId=env-1&projectId=proj-1";

function RoutedPage() {
  const { pathname, search } = useLocation();
  if (!pathname.startsWith(extensionsPrefix)) return null;
  return (
    <PluginPageSurface
      id={decodeURIComponent(pathname.slice(extensionsPrefix.length))}
      scope={validatePluginPageSearch(search)}
    />
  );
}

function setupPages() {
  const [overview, details] = [
    { localId: "overview", kind: "navigation.page", title: "Project overview", order: 0 },
    { localId: "details", kind: "navigation.page", title: "Project details", order: 1 },
  ] as const;
  const release = {
    format: 1,
    pluginId: "example/plugin",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [overview, details],
    artifacts: { web: { entry: "/plugin/mf-manifest.json", expose: "./ui" } },
  } as const;
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  const Overview = vi.fn((_props: PluginPageProps) => <h1>Project overview</h1>);
  const Details = vi.fn((_props: PluginPageProps) => <h1>Project details</h1>);
  const unload = registry.register(release, {
    uiPlugin: {
      ...release,
      target: "web",
      contributions: [
        { ...overview, Component: Overview },
        { ...details, Component: Details },
      ],
    },
  });
  return { Overview, Details, unload, [Symbol.dispose]: installUiComposition(registry) };
}

it("renders a zero-thread project page and opens another page in the same project scope", async () => {
  using pages = setupPages();
  await using screen = await render(<RoutedPage />, {
    router: `${extensionsPrefix}${overviewId}${projectSearch}`,
  });
  const router = screen.router!;
  const history: RouterHistory = router.history;
  const paths = [history.location.pathname];
  using _history = {
    [Symbol.dispose]: history.subscribe(({ location }) => paths.push(location.pathname)),
  };

  const overview = screen.getByRole("heading", { name: "Project overview" });
  await expect.element(overview).toBeVisible();
  const [{ scope, openPluginView }] = pages.Overview.mock.lastCall!;
  expect(scope).toEqual(projectScope);
  await expect
    .element(screen.getByTestId("feature-client"))
    .toHaveAttribute("data-scope", JSON.stringify({ ...projectScope, threadId: null }));

  await expect(act(() => openPluginView(detailsId))).resolves.toBe(true);
  await expect.element(screen.getByRole("heading", { name: "Project details" })).toBeVisible();
  expect(pages.Details.mock.lastCall?.[0].scope).toEqual(projectScope);
  expect(router.state.location.search).toEqual(projectScope);
  expect(paths).toEqual([`${extensionsPrefix}${overviewId}`, `${extensionsPrefix}${detailsId}`]);
  await act(() => history.back());
  await expect.element(overview).toBeVisible();
  await expect(act(() => openPluginView(detailsId))).resolves.toBe(false);
  expect(router.state.location.pathname).toBe(`${extensionsPrefix}${overviewId}`);
});

it("shows the unavailable status for an unknown page", async () => {
  using _pages = setupPages();
  await using screen = await render(<RoutedPage />, {
    router: `${extensionsPrefix}example/plugin/missing${projectSearch}`,
  });

  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("This extension page is unavailable.");
});

it("removes an unloaded page and refuses a previously captured openPluginView", async () => {
  using pages = setupPages();
  await using screen = await render(<RoutedPage />, {
    router: `${extensionsPrefix}${overviewId}${projectSearch}`,
  });
  const overview = screen.getByRole("heading", { name: "Project overview" });
  await expect.element(overview).toBeVisible();
  const [{ openPluginView }] = pages.Overview.mock.lastCall!;

  await act(pages.unload);

  await expect.element(overview).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("This extension page is unavailable.");
  await expect(act(() => openPluginView(detailsId))).resolves.toBe(false);
});

it("keeps the selected result out of the feature owner and clears it on ordinary navigation", async () => {
  using pages = setupPages();
  const resultKey = "decision:9:p:c3JjL2FjY291bnQudHM";
  const scopedResult = { ...projectScope, threadId: "thread-1" };
  await using screen = await render(<RoutedPage />, {
    router: `${extensionsPrefix}${overviewId}${projectSearch}&threadId=thread-1&resultKey=${resultKey}`,
  });
  await expect.element(screen.getByRole("heading", { name: "Project overview" })).toBeVisible();
  expect(pages.Overview.mock.lastCall?.[0]).toMatchObject({ resultKey, scope: scopedResult });
  await expect
    .element(screen.getByTestId("feature-client"))
    .toHaveAttribute("data-scope", JSON.stringify(scopedResult));

  await act(() => screen.router!.navigate(pluginPageLink({ id: detailsId }, projectScope)));
  await expect.element(screen.getByRole("heading", { name: "Project details" })).toBeVisible();
  expect(pages.Details.mock.lastCall?.[0]?.resultKey).toBeUndefined();
});
