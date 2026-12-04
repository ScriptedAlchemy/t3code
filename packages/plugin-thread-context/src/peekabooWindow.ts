// @effect-diagnostics nodeBuiltinImport:off -- This Node-only proof invokes and reads the output of a local executable.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { PLUGIN_PREVIEW_MAX_FRAME_BYTES } from "@t3tools/contracts";

export interface PeekabooWindow {
  readonly executable: string;
  readonly pid: string;
  readonly windowId: string;
}

export async function capturePeekabooWindow(
  { executable, pid, windowId }: PeekabooWindow,
  signal?: AbortSignal,
) {
  if (
    !executable ||
    !NodePath.isAbsolute(executable) ||
    !pid ||
    !/^[1-9][0-9]{0,9}$/.test(pid) ||
    !windowId ||
    !/^[1-9][0-9]{0,9}$/.test(windowId)
  ) {
    throw new Error(
      "Peekaboo requires an absolute executable path, a PID, and a numeric window ID.",
    );
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone native proof checks the OS that will spawn the CLI.
  if (NodeOS.platform() !== "darwin") {
    throw new Error("Peekaboo window capture requires a macOS execution host.");
  }

  const runPeekaboo = NodeUtil.promisify(NodeChildProcess.execFile);
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-peekaboo-"));
  try {
    const path = NodePath.join(directory, "window.png");
    await runPeekaboo(
      executable,
      [
        "see",
        "--pid",
        pid,
        "--window-id",
        windowId,
        "--no-elements",
        "--format",
        "png",
        "--path",
        path,
      ],
      { timeout: 15_000, maxBuffer: 64 * 1024, killSignal: "SIGKILL", ...(signal && { signal }) },
    ).catch(() => {
      throw new Error(
        "Peekaboo could not capture the selected window. Check window ownership and Screen Recording permission.",
      );
    });

    const file = await NodeFSP.open(path, "r");
    try {
      const buffer = Buffer.alloc(PLUGIN_PREVIEW_MAX_FRAME_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length < 24 || length > PLUGIN_PREVIEW_MAX_FRAME_BYTES) {
        throw new Error("Captured PNG is outside T3’s preview byte limit.");
      }

      const bytes = buffer.subarray(0, length);
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (
        width === 0 ||
        width > 8192 ||
        height === 0 ||
        height > 8192 ||
        ![137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value) ||
        bytes.readUInt32BE(8) !== 13 ||
        bytes.toString("ascii", 12, 16) !== "IHDR"
      ) {
        throw new Error("Captured PNG fails T3’s preview image validation.");
      }
      return { bytes: Uint8Array.from(bytes), width, height, contentType: "image/png" as const };
    } finally {
      await file.close();
    }
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}
