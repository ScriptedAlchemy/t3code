import { EnvironmentId, type VcsRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

const mocks = rs.hoisted(() => ({
  resolvedQueries: new Set<string>(),
  refreshLocalStatus: rs.fn(),
}));
const statusAtom = Atom.make<AsyncResult.AsyncResult<unknown, never>>(
  AsyncResult.initial(true),
).pipe(Atom.keepAlive);

rs.mock("../state/vcs", () => {
  const actual = actualStateVcs;
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: () => statusAtom },
  };
});

rs.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: () => mocks.refreshLocalStatus,
}));

const REFS: VcsRef[] = ["develop", "main", "origin/main", "origin/feature/main-nav"].map(
  (name) => ({ name, current: false, isDefault: false, worktreePath: null }),
);

// Like the real hook, a pending query keeps showing the last answered query's refs.
rs.mock(import("../state/queries"), () => ({
  ...actualStateQueries,
  usePaginatedBranches: (target) => {
    const query = target.query ?? "";
    const resolved = mocks.resolvedQueries.has(query);
    const shownQuery = resolved ? query : [...mocks.resolvedQueries].at(-1);
    const refs =
      shownQuery === undefined ? [] : REFS.filter((ref) => ref.name.includes(shownQuery));
    return {
      data:
        shownQuery === undefined
          ? null
          : {
              refs,
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: refs.length,
            },
      refs,
      error: null,
      isPending: !resolved,
      isLoadingFirstPage: !resolved,
      isFetchingNextPage: false,
      refresh: () => {},
      loadNext: () => {},
    };
  },
}));

import "~/index.css";
import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { WorktreeBaseBranchPicker } from "./WorktreeBaseBranchPicker";
import * as actualStateVcs from "../state/vcs" with { rstest: "importActual" };
import * as actualStateQueries from "../state/queries" with { rstest: "importActual" };
import { typeKeys, pressKeys } from "../../test/browserActions";

function setup() {
  mocks.resolvedQueries = new Set([""]);
  mocks.refreshLocalStatus.mockReset();
  appAtomRegistry.set(statusAtom, AsyncResult.initial(true));
}

describe("WorktreeBaseBranchPicker", () => {
  it("does not offer a non-matching retained ref while a search is pending", async () => {
    setup();
    const onValueChange = rs.fn();
    const picker = () => (
      <WorktreeBaseBranchPicker
        environmentId={EnvironmentId.make("primary")}
        cwd="/repo"
        value=""
        onValueChange={onValueChange}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />
    );
    await using screen = await render(picker());
    await screen.getByRole("combobox").click();
    await expect.element(page.getByRole("option", { name: "develop" })).toBeAttached();

    await typeKeys(page.getByPlaceholder("Search refs..."), "main");
    await screen.rerender(picker());

    await expect.element(page.getByRole("option", { name: "develop" })).not.toBeAttached();
    await expect
      .element(page.getByRole("option", { name: "main", exact: true }))
      .toHaveAttribute("data-highlighted");
    await pressKeys("{Enter}");
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("main");
  });
});
