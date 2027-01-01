import { asLocator, typeKeys } from "../../../test/browserActions";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { isMacPlatform } from "~/lib/utils";
import { render } from "../../../test/render";
import FileBrowserPanel from "./FileBrowserPanel";

const entries: readonly ProjectEntry[] = [
  { path: "src", kind: "directory" },
  { path: "README.md", kind: "file" },
];
const loadingDirectories: ReadonlySet<string> = new Set();
const directory: {
  entries: readonly ProjectEntry[];
  load: (directoryPath: string) => Promise<void>;
  refresh: () => void;
  revalidate: (directoryPath: string) => void;
  ready: boolean;
  error: null;
  isPending: boolean;
  loadingDirectories: ReadonlySet<string>;
} = {
  entries,
  load: () => Promise.resolve(),
  refresh: () => {},
  revalidate: () => {},
  ready: true,
  error: null,
  isPending: false,
  loadingDirectories,
};
const pathSearch = {
  get entries(): readonly ProjectEntry[] {
    return [];
  },
  isPending: false,
  error: null,
  truncated: false,
  refresh: () => {},
};

rs.mock("./useDirectoryEntries", () => ({ useDirectoryEntries: () => directory }));
rs.mock("~/state/queries", () => ({ useProjectPathSearch: () => pathSearch }));
rs.mock("~/fileContextMenu", () => ({
  useFileContextMenu: () => ({ buildItems: () => [], activate: () => Promise.resolve() }),
}));
const downloadFile = rs.fn();
rs.mock("./useFileDownload", () => ({ useFileDownload: () => downloadFile }));
const contextMenuChoice = rs.hoisted(() => ({ value: null as string | null }));
rs.mock("~/localApi", () => {
  const actual = rs.requireActual<typeof import("~/localApi")>("~/localApi");
  return {
    ...actual,
    readLocalApi: () =>
      contextMenuChoice.value === null
        ? actual.readLocalApi()
        : ({ contextMenu: { show: async () => contextMenuChoice.value } } as never),
  };
});
rs.mock("~/hooks/useWorkspaceMutationRefresh", () => ({ useWorkspaceMutationRefresh: () => {} }));

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

function withDirectoryListing(listing: readonly ProjectEntry[]): Disposable {
  directory.entries = listing;
  return {
    [Symbol.dispose]: () => {
      directory.entries = entries;
      directory.ready = true;
    },
  };
}

function chooseContextMenuItem(id: string): Disposable {
  contextMenuChoice.value = id;
  return { [Symbol.dispose]: () => (contextMenuChoice.value = null) };
}

function openContextMenu(row: HTMLElement) {
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: 10,
      clientY: 10,
    }),
  );
}

describe("FileBrowserPanel", () => {
  it("dragging a file row carries a composer mention without opening it, and dragend restores the selection", async () => {
    using _listing = withDirectoryListing([...entries, { path: "LICENSE", kind: "file" }]);
    const onOpenFile = rs.fn();
    const renderPanel = (selectedPath: string | null = null) => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo"
        projectName="repo"
        selectedPath={selectedPath}
        selectedPathRevealId={0}
        onOpenFile={onOpenFile}
        workspaceMutationId={null}
      />
    );
    await using screen = await render(renderPanel());
    await rs.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    const row = findTreeRow("README.md")!;
    const selectedRow = findTreeRow("LICENSE")!;
    selectedRow.click();
    await rs.waitFor(() => expect(selectedRow.getAttribute("aria-selected")).toBe("true"));
    await screen.rerender(renderPanel("LICENSE"));
    onOpenFile.mockClear();

    const dataTransfer = new DataTransfer();
    row.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, composed: true, dataTransfer }),
    );
    // The tree selects the row the drag picked up; mid-drag that must not open it.
    await rs.waitFor(() => expect(row.getAttribute("aria-selected")).toBe("true"));

    expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toContain("README.md");
    expect(onOpenFile).not.toHaveBeenCalled();

    await screen.rerender(renderPanel("LICENSE"));
    row.dispatchEvent(new DragEvent("dragend", { bubbles: true, composed: true, dataTransfer }));
    await rs.waitFor(() => expect(row.getAttribute("aria-selected")).not.toBe("true"));
    expect(selectedRow.getAttribute("aria-selected")).toBe("true");
    expect(onOpenFile).not.toHaveBeenCalled();

    row.click();
    await rs.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(1));

    // The selection stays put, so reopening the selected file must not depend on a selection change.
    row.click();
    await rs.waitFor(() => expect(onOpenFile).toHaveBeenCalledTimes(2));
  });

  it("opens and mentions a file under a folder literally named ~ as a workspace-relative path", async () => {
    using _listing = withDirectoryListing([
      { path: "~", kind: "directory" },
      { path: "~/notes.txt", kind: "file" },
    ]);
    using _choice = chooseContextMenuItem("add-to-chat");
    const onOpenFile = rs.fn();
    const insertTextAtEnd = rs.fn<ChatComposerHandle["insertTextAtEnd"]>(() => true);
    await using _screen = await render(
      <ComposerHandleContext.Provider
        value={{
          current: { insertTextAtEnd } as Partial<ChatComposerHandle> as ChatComposerHandle,
        }}
      >
        <FileBrowserPanel
          environmentId={EnvironmentId.make("env-files-tilde")}
          cwd="/repo-tilde"
          projectName="repo"
          selectedPath={null}
          selectedPathRevealId={0}
          onOpenFile={onOpenFile}
          workspaceMutationId={null}
        />
      </ComposerHandleContext.Provider>,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await search.fill("notes");
    await rs.waitFor(() => expect(findTreeRow("~/notes.txt")).not.toBeNull());
    const row = findTreeRow("~/notes.txt")!;
    row.click();
    await rs.waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("./~/notes.txt", "preview"));

    openContextMenu(row);
    await rs.waitFor(() =>
      expect(insertTextAtEnd).toHaveBeenCalledWith("[notes.txt](./~/notes.txt) ", {
        ensureLeadingBoundary: true,
      }),
    );

    const dataTransfer = new DataTransfer();
    row.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, composed: true, dataTransfer }),
    );
    expect(dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toBe("[notes.txt](./~/notes.txt)");

    // The tree cancels drags during a search, so no dragend follows; clicks must still open files.
    onOpenFile.mockClear();
    row.click();
    await rs.waitFor(() => expect(onOpenFile).toHaveBeenCalledWith("./~/notes.txt", "preview"));
  });

  it("Cmd/Ctrl+F focuses the file search on a non-Latin keyboard layout", async () => {
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-find-shortcut-layout"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const refresh = page.getByRole("button", { name: "Refresh workspace files" });
    await expect.element(refresh).toBeVisible();
    const refreshButton = document.querySelector<HTMLElement>(
      '[aria-label="Refresh workspace files"]',
    )!;
    refreshButton.focus();

    const isMac = isMacPlatform(navigator.platform);
    // A Russian layout's physical F key reports "а".
    refreshButton.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "а",
        code: "KeyF",
        metaKey: isMac,
        ctrlKey: !isMac,
        bubbles: true,
        cancelable: true,
      }),
    );

    await expect.element(page.getByRole("searchbox", { name: "Search repo files" })).toBeFocused();
  });

  it("downloads a file under a folder literally named ~ as a workspace-relative path", async () => {
    using _listing = withDirectoryListing([
      { path: "~", kind: "directory" },
      { path: "~/notes.txt", kind: "file" },
      { path: "README.md", kind: "file" },
    ]);
    using _choice = chooseContextMenuItem("download");
    downloadFile.mockClear();
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-tilde-download")}
        cwd="/repo-tilde"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await typeKeys(search, "notes");
    await rs.waitFor(() => expect(findTreeRow("~/notes.txt")).not.toBeNull());
    openContextMenu(findTreeRow("~/notes.txt")!);
    await rs.waitFor(() =>
      expect(downloadFile).toHaveBeenCalledWith("/repo-tilde", ["./~/notes.txt"]),
    );

    await asLocator(search).fill("README");
    await rs.waitFor(() => expect(findTreeRow("README.md")).not.toBeNull());
    openContextMenu(findTreeRow("README.md")!);
    await rs.waitFor(() => expect(downloadFile).toHaveBeenCalledWith("/repo-tilde", ["README.md"]));
  });

  it("search keeps typed spaces and casing while filtering", async () => {
    using _listing = withDirectoryListing([...entries, { path: "my notes.md", kind: "file" }]);
    await using _screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-search-spaces"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />,
    );
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await typeKeys(search, "My notes");

    await expect.element(search).toHaveValue("My notes");
    await rs.waitFor(() => {
      expect(findTreeRow("my notes.md")).not.toBeNull();
      expect(findTreeRow("README.md")).toBeNull();
    });
  });

  it("lists a folder opened during search, with its unlisted ancestors and only child", async () => {
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-open-in-search"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    using _listing = withDirectoryListing([{ path: "packages", kind: "directory" }]);
    using load = rs.spyOn(directory, "load");
    using _search = rs
      .spyOn(pathSearch, "entries", "get")
      .mockReturnValue([{ path: "packages/app/dist", kind: "directory", ignored: true }]);
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await search.fill("dist");
    const folder = "packages/app/dist/";
    await rs.waitFor(() => expect(findTreeRow(folder)?.ariaExpanded).toBe("true"));
    findTreeRow(folder)!.click();
    await rs.waitFor(() => expect(findTreeRow(folder)?.ariaExpanded).toBe("false"));
    expect(load).not.toHaveBeenCalled();

    findTreeRow(folder)!.click();
    await rs.waitFor(() =>
      expect(load.mock.calls.map(([path]) => path)).toEqual(
        expect.arrayContaining(["packages", "packages/app", "packages/app/dist"]),
      ),
    );

    directory.entries = [
      { path: "packages", kind: "directory" },
      { path: "packages/app", kind: "directory" },
      { path: "packages/app/dist", kind: "directory", ignored: true },
      { path: "packages/app/dist/assets", kind: "directory", ignored: true },
    ];
    await screen.rerender(renderPanel());
    await rs.waitFor(() => expect(load).toHaveBeenCalledWith("packages/app/dist/assets"));
    await expect.element(search).toHaveValue("dist");
  });

  it("keeps an open search accurate when a very large folder listing arrives", async () => {
    const renderPanel = () => (
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files")}
        cwd="/repo-large-folder-3"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        workspaceMutationId={null}
      />
    );
    using _listing = withDirectoryListing([
      ...entries,
      { path: "lib", kind: "directory" },
      { path: "lib/generated-existing.ts", kind: "file" },
    ]);
    await using screen = await render(renderPanel());
    const search = page.getByRole("searchbox", { name: "Search repo files" });
    await asLocator(search).fill("generated-");
    await rs.waitFor(() => expect(findTreeRow("lib/generated-existing.ts")).not.toBeNull());

    directory.entries = [
      ...directory.entries,
      ...Array.from({ length: 2_000 }, (_, index): ProjectEntry => {
        const name = String((index * 7_919) % 2_000).padStart(4, "0");
        return { path: `src/generated-${name}.ts`, kind: "file" };
      }),
    ];
    await screen.rerender(renderPanel());

    await rs.waitFor(() => expect(findTreeRow("src/generated-0000.ts")).not.toBeNull());
    expect(findTreeRow("lib/generated-existing.ts")).not.toBeNull();
    await expect.element(search).toHaveValue("generated-");
  });

  it("reports and downloads all selected files while skipping directories", async () => {
    using _listing = withDirectoryListing([
      { path: "src", kind: "directory" },
      { path: "a.txt", kind: "file" },
      { path: "b.txt", kind: "file" },
      { path: "c.txt", kind: "file" },
    ]);
    using _choice = chooseContextMenuItem("download");
    downloadFile.mockClear();
    const onSelectedFilesChange = rs.fn();
    await using screen = await render(
      <FileBrowserPanel
        environmentId={EnvironmentId.make("env-files-multi")}
        cwd="/repo-multi"
        projectName="repo"
        selectedPath={null}
        selectedPathRevealId={0}
        onOpenFile={() => {}}
        onSelectedFilesChange={onSelectedFilesChange}
        workspaceMutationId={null}
      />,
    );
    await rs.waitFor(() => expect(findTreeRow("c.txt")).not.toBeNull());
    const isMac = isMacPlatform(navigator.platform);
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const rowA = findTreeRow("a.txt")!;
    const rowB = findTreeRow("b.txt")!;
    const rowC = findTreeRow("c.txt")!;
    const rowSrc = findTreeRow("src/")!;

    rowA.click();
    rowB.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, ...mod }));
    rowSrc.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, ...mod }));
    await rs.waitFor(() =>
      expect(onSelectedFilesChange).toHaveBeenLastCalledWith(["a.txt", "b.txt"]),
    );

    openContextMenu(rowA);
    await rs.waitFor(() =>
      expect(downloadFile).toHaveBeenCalledWith("/repo-multi", ["a.txt", "b.txt"]),
    );

    // Right-clicking an unselected row downloads only that row.
    downloadFile.mockClear();
    openContextMenu(rowC);
    await rs.waitFor(() => expect(downloadFile).toHaveBeenCalledWith("/repo-multi", ["c.txt"]));

    await screen.unmount();
    expect(onSelectedFilesChange).toHaveBeenLastCalledWith([]);
  });
});
