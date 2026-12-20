import { RegistryContext } from "@effect/atom-react";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { createComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { composerLayoutRelease } from "@t3tools/plugin-composer-layout/release";

import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DraftSymbolSearch } from "./DraftSymbolSearch";
import { installUiComposition } from "../../federation/uiComposition";
import { ComposerExtensionSurface } from "./ComposerExtensionSurface";

vi.mock(
  import("../../federation/featureClient"),
  () =>
    ({
      HostFeatureClientProvider: ({ children }: { children: import("react").ReactNode }) =>
        children,
    }) as never,
);

const state = vi.hoisted(() => ({ reads: [] as unknown[], permitted: true }));

vi.mock(
  import("../../state/server"),
  () =>
    ({
      serverEnvironment: {
        configValueAtom: () => Atom.make({ environment: { capabilities: { projectCode: true } } }),
      },
    }) as never,
);

vi.mock(
  import("../../state/projectCode"),
  () =>
    ({
      projectCode: {
        query: Object.assign(
          (target: unknown) => {
            state.reads.push(target);
            return Atom.make(
              AsyncResult.success({
                coverage: { state: "partial" },
                matches: [
                  {
                    symbol: {
                      id: "one",
                      name: "choose_contracts",
                      path: "scripts/shadow_books/rules.py",
                      startLine: 152,
                    },
                  },
                ],
              }),
            );
          },
          { permissionAtom: () => Atom.make(state.permitted) },
        ),
      },
    }) as never,
);

it("searches the selected project before a draft has a server thread", async () => {
  state.reads = [];
  state.permitted = true;
  const release: UiPluginRelease = {
    ...composerLayoutRelease(),
    pluginId: "example/tracedecay-search",
    releaseId: "symbol-search-v1",
    contributions: [{ localId: "symbols", kind: "toolbar", order: 60 }],
  };
  const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
  registry.register(release, {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [
        { localId: "symbols", kind: "toolbar", Component: () => <span>Thread-only worker</span> },
      ],
    },
  });
  const restore = installUiComposition(registry);
  using cleanup = { [Symbol.dispose]: restore };
  const snapshot = {
    environmentId: "main-mac",
    projectId: "bot",
    threadId: null,
    draftKey: "new-bot",
    revision: 0,
    text: "",
    attachmentCount: 0,
    canEdit: true,
    canSubmit: false,
    disabledReason: null,
    isRunning: false,
  };
  const composer = (threadId: string | null) => (
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <form
        onSubmit={() => {
          throw new Error("Search must not send the draft.");
        }}
      >
        <ComposerExtensionSurface
          snapshot={{ ...snapshot, threadId }}
          onEdit={() => false}
          onSubmit={() => false}
        />
      </form>
    </RegistryContext.Provider>
  );
  await using view = await render(composer(null));
  expect(state.reads).toEqual([]);
  await view.getByRole("button", { name: "Find symbol" }).click();
  await view.getByRole("searchbox", { name: "Symbol name" }).fill("choose_contracts");
  expect(state.reads).toEqual([]);
  await userEvent.keyboard("{Enter}");
  await expect.element(view.getByText("scripts/shadow_books/rules.py:152")).toBeVisible();
  expect(state.reads).toEqual([
    {
      environmentId: "main-mac",
      input: {
        projectId: "bot",
        query: { operation: "search", text: "choose_contracts", limit: 10 },
      },
    },
  ]);
  await view.rerender(composer("existing-thread"));
  await expect.element(view.getByText("Thread-only worker")).toBeVisible();
  await expect.element(view.getByRole("button", { name: "Find symbol" })).not.toBeInTheDocument();
});

it("does not query a project without file read permission", async () => {
  state.reads = [];
  state.permitted = false;
  await using view = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <DraftSymbolSearch environmentId="main-mac" projectId="bot" />
    </RegistryContext.Provider>,
  );
  await expect
    .element(view.getByRole("button", { name: "Symbol search unavailable" }))
    .toBeDisabled();
  expect(state.reads).toEqual([]);
});
