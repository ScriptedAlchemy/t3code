// @effect-diagnostics globalConsole:off -- The CLI reports only bounded proof metadata.
import { capturePeekabooWindow } from "../../../packages/plugin-thread-context/src/peekabooWindow.ts";
import { validPreviewImage } from "../src/plugins/previewImage.ts";

async function main() {
  const [executable, pid, windowId, ...extra] = process.argv.slice(2);
  if (!executable || !pid || !windowId || extra.length > 0) {
    throw new Error("Usage: node check-peekaboo-window.ts /path/to/peekaboo <pid> <window-id>");
  }
  const capture = await capturePeekabooWindow({ executable, pid, windowId });
  if (!validPreviewImage(capture)) {
    throw new Error("Captured PNG fails T3’s preview image validation.");
  }
  console.log(
    JSON.stringify({
      result: "accepted",
      width: capture.width,
      height: capture.height,
      bytes: capture.bytes.length,
    }),
  );
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Window capture failed.");
  process.exitCode = 1;
});
