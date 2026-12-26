import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectSearchEntriesResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, rs } from "@rstest/core";

const searches = rs.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  requested: [] as string[],
}));

const primaryEnvironmentId = EnvironmentId.make("primary");
const activeThreadRef = {
  environmentId: primaryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
} as const;

rs.mock(import("../../hooks/useActiveProjectTarget"), () => ({
  useActiveProjectTarget: () => ({
    environmentId: primaryEnvironmentId,
    cwd: "/repo",
    projectName: "demo-app",
    threadRef: activeThreadRef,
  }),
}));
rs.mock(import("../../state/filesystem"), () => ({
  ...rs.requireActual<typeof import("../../state/filesystem")>("../../state/filesystem"),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
rs.mock(import("../../state/projects"), () => {
  const actual = rs.requireActual<typeof import("../../state/projects")>("../../state/projects");
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      searchEntries: ((target: { input: { query: string } }) => {
        searches.requested.push(target.input.query);
        return searches.atoms.get(target.input.query);
      }) as unknown as typeof actual.projectEnvironment.searchEntries,
    },
  };
});

import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { ProjectFilePicker } from "./ProjectFilePicker";

import { typeKeys, pressKeys } from "../../../test/browserActions";

function searchAtom(query: string) {
  const atom = Atom.make<AsyncResult.AsyncResult<ProjectSearchEntriesResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  searches.atoms.set(query, atom);
  return atom;
}

function fileResults(...paths: ReadonlyArray<string>) {
  return AsyncResult.success({
    entries: paths.map((path) => ({ path, kind: "file" as const })),
    truncated: false,
  });
}

function resetSearches() {
  searches.atoms.clear();
  searches.requested.length = 0;
  return AtomRegistry.make();
}

describe("useProjectFilePickerQuery", () => {
  it("ignores stale Enter/click while a narrower search loads and opens the highlighted result once it arrives", async () => {
    const registry = resetSearches();
    const initial = searchAtom("");
    const narrowedMulti = searchAtom("d");
    const narrowedSingle = searchAtom("de");
    const setOpen = rs.fn();

    // Isolated picker test; no router navigation is exercised.
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ProjectFilePicker setOpen={setOpen} />
      </RegistryContext.Provider>,
      { router: false },
    );
    using openFile = rs
      .spyOn(useRightPanelStore.getState(), "openFile")
      .mockImplementation(() => {});

    await rs.waitFor(() => expect(searches.requested).toContain(""));
    registry.set(initial, fileResults("src/alpha.ts", "src/beta.ts", "src/gamma.ts"));
    await expect.element(screen.getByRole("option", { name: /beta\.ts/ })).toBeVisible();

    const search = screen.getByPlaceholder("Search files…");
    await typeKeys(search, "d");
    await pressKeys("{ArrowDown}");
    await rs.waitFor(() => expect(searches.requested).toContain("d"));

    registry.set(narrowedMulti, fileResults("src/alpha.ts", "src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await typeKeys(search, "e");
    await rs.waitFor(() => expect(searches.requested).toContain("de"));

    await pressKeys("{Enter}");
    await screen.getByRole("option", { name: /alpha\.ts/ }).click();
    expect(openFile).not.toHaveBeenCalled();
    expect(setOpen).not.toHaveBeenCalled();

    await pressKeys("{ArrowDown}");

    registry.set(narrowedSingle, fileResults("src/delta.ts"));
    await expect
      .element(screen.getByRole("option", { name: /delta\.ts/ }))
      .toHaveAttribute("data-active", "true");

    await pressKeys("{Enter}");
    expect(openFile).toHaveBeenCalledExactlyOnceWith(activeThreadRef, "src/delta.ts");
    expect(setOpen).toHaveBeenCalledWith(false);
  });
});
