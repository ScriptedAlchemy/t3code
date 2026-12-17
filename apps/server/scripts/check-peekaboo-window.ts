// oxlint-disable effecttsgo/global-console -- The CLI reports only bounded proof metadata.
import {
  capturePeekabooWindow,
  provePeekabooClick,
} from "../../../packages/plugin-thread-context/src/peekabooWindow.ts";
import { validPreviewImage } from "../src/plugins/previewImage.ts";

async function main() {
  const [executable, pid, windowId, ...extra] = process.argv.slice(2);
  if (
    !executable ||
    !pid ||
    !windowId ||
    (extra.length !== 0 && (extra.length !== 2 || extra[0] !== "--click"))
  ) {
    throw new Error(
      "Usage: node check-peekaboo-window.ts /path/to/peekaboo <pid> <window-id> [--click x,y]",
    );
  }

  const window = { executable, pid, windowId };
  const click = extra[1] === undefined ? undefined : await provePeekabooClick(window, extra[1]);
  const capture = click?.after ?? (await capturePeekabooWindow(window)).capture;
  if (!validPreviewImage(capture)) {
    throw new Error("Captured PNG fails T3’s preview image validation.");
  }
  console.log(
    JSON.stringify({
      result: "accepted",
      width: capture.width,
      height: capture.height,
      bytes: capture.bytes.length,
      ...(click && {
        click: "reported-success",
        frameBytesChanged: !Buffer.from(click.before.bytes).equals(capture.bytes),
      }),
    }),
  );
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Window capture failed.");
  process.exitCode = 1;
});
