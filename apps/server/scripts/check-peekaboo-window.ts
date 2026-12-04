import { execFile } from "node:child_process";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { PLUGIN_PREVIEW_MAX_FRAME_BYTES } from "@t3tools/contracts";

import { validPreviewImage } from "../src/plugins/previewImage.ts";

// Run on the macOS execution host against an explicitly selected test window.
async function main() {
  const [executable, pid, windowId, ...extra] = process.argv.slice(2);
  if (
    !executable ||
    !isAbsolute(executable) ||
    !pid ||
    !/^[1-9][0-9]{0,9}$/.test(pid) ||
    !windowId ||
    !/^[1-9][0-9]{0,9}$/.test(windowId) ||
    extra.length > 0
  ) {
    throw new Error("Usage: node check-peekaboo-window.ts /path/to/peekaboo <pid> <window-id>");
  }
  if (process.platform !== "darwin") {
    throw new Error("Peekaboo window capture requires a macOS execution host.");
  }

  const runPeekaboo = promisify(execFile);
  const directory = await mkdtemp(join(tmpdir(), "t3-peekaboo-"));
  try {
    const path = join(directory, "window.png");
    await runPeekaboo(
      executable,
      [
        "see",
        "--pid", pid,
        "--window-id", windowId,
        "--no-elements",
        "--format", "png",
        "--path", path,
      ],
      { timeout: 15_000, maxBuffer: 64 * 1024, killSignal: "SIGKILL" },
    ).catch(() => {
      throw new Error(
        "Peekaboo could not capture the selected window. Check window ownership and Screen Recording permission.",
      );
    });

    const file = await open(path, "r");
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
        !validPreviewImage({ bytes, width, height, contentType: "image/png" })
      ) {
        throw new Error("Captured PNG fails T3’s preview image validation.");
      }
      console.log(JSON.stringify({ result: "accepted", width, height, bytes: length }));
    } finally {
      await file.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Window capture failed.");
  process.exitCode = 1;
});
