// oxlint-disable-next-line effecttsgo/node-builtin-import -- Match native filesystem identities across capture and evidence reads.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Use bigint inode and timestamp values.
import * as NodeFSP from "node:fs/promises";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";

export const checkpointCheckoutFingerprint = (cwd: string, path: Path.Path) =>
  Effect.promise(async () => {
    try {
      const root = await NodeFSP.realpath(cwd);
      const [directory, marker] = await Promise.all([
        NodeFSP.lstat(root, { bigint: true }),
        NodeFSP.lstat(path.join(root, ".git"), { bigint: true }),
      ]);
      if (!directory.isDirectory() || (!marker.isDirectory() && !marker.isFile())) return null;
      return NodeCrypto.createHash("sha256")
        .update(
          [
            root,
            String(directory.dev),
            String(directory.ino),
            String(directory.birthtimeNs),
            String(marker.dev),
            String(marker.ino),
            String(marker.birthtimeNs),
            // The linked worktree marker is a file that can be rewritten in place.
            marker.isFile() ? String(marker.ctimeNs) : "",
          ].join("\0"),
        )
        .digest("hex");
    } catch {
      return null;
    }
  });
