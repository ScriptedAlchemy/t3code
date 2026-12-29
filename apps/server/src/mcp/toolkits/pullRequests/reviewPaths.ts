import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import type * as Path from "effect/Path";
import { threadPullRequestKeysEqual } from "../../../sourceControl/threadPullRequests.ts";
import { isWithinRoot } from "../../../workspace/KnownWorkspaces.ts";
import type { ThreadFolder } from "../../../workspace/WorkspaceFolders.ts";

export function workspaceReviewPaths(
  path: Path.Path,
  target: ThreadPullRequestKey,
  repositories: ReadonlyArray<{
    readonly host: string;
    readonly repository: string;
    readonly folders: readonly string[];
  }>,
  workspaceRoot: string,
  worktreePath: string | null,
  folders: readonly ThreadFolder[],
  paths: readonly string[],
): string[] {
  const sources = new Set(
    repositories.flatMap(({ host, repository, folders }) =>
      threadPullRequestKeysEqual(target, { host, repository, number: target.number })
        ? folders
        : [],
    ),
  );
  const cwd = worktreePath ?? workspaceRoot;
  const checkouts = new Set<string>();
  // A task workspace maps each source separately. A standalone worktree replaces the root.
  if (sources.has(workspaceRoot) && (worktreePath === null || folders.length === 0)) {
    checkouts.add(cwd);
  }
  for (const folder of folders) {
    if (folder.isGitRepository && sources.has(folder.repositoryPath ?? folder.path)) {
      checkouts.add(folder.path);
    }
  }
  const [checkout] = checkouts;
  if (checkouts.size !== 1 || !checkout || !isWithinRoot(path, checkout, cwd)) return [];
  const prefix = path.relative(cwd, checkout).split(path.sep).join("/");
  return paths.flatMap((file) => {
    if (
      file.includes("\\") ||
      /^[a-z]:/i.test(file) ||
      file.split("/").some((part) => !part || part === "." || part === "..")
    )
      return [];
    return [prefix ? `${prefix}/${file}` : file];
  });
}
