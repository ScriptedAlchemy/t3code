// oxlint-disable effecttsgo/global-console -- The CLI reports only bounded proof metadata.

import {
  capturePeekabooWindow,
  clickPeekabooWindow,
  peekabooWindow,
  PeekabooWindowError,
} from "../../../examples/plugin-thread-context/src/peekabooWindow.ts";
import { validPreviewImage } from "../src/plugins/previewImage.ts";

const usage =
  "Usage: node check-peekaboo-window.ts /absolute/path/to/peekaboo <pid> <window-id> [--click x,y]";

async function main() {
  const [executable, pid, windowId, ...extra] = process.argv.slice(2);
  const click = extra.length === 2 && extra[0] === "--click" ? extra[1] : undefined;
  if (extra.length !== 0 && click === undefined) throw new Error(usage);
  // The same selection the opt-in emitted proof uses, so the preflight cannot pass on a window
  // the proof would refuse.
  const window = peekabooWindow({ executable, pid, windowId });
  if (window === undefined) throw new Error(usage);

  // Ctrl-C ends the child and its frame; a click already issued stays reported as uncertain.
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => controller.abort());
  const options = { signal: controller.signal };

  const clicked =
    click === undefined ? undefined : await clickPeekabooWindow(window, click, options);
  const capture = clicked?.after ?? (await capturePeekabooWindow(window, options));
  if (!validPreviewImage(capture)) {
    throw new PeekabooWindowError({ reason: "invalid-image" });
  }
  const uncertain = clicked?.effect === "unverifiable";
  if (uncertain) process.exitCode = 1;
  console.log(
    JSON.stringify({
      result: uncertain ? "uncertain" : "accepted",
      width: capture.width,
      height: capture.height,
      bytes: capture.bytes.length,
      ...(clicked && {
        click: clicked.effect,
        frameBytesChanged: !Buffer.from(clicked.before.bytes).equals(capture.bytes),
      }),
    }),
  );
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Window capture failed.");
  process.exitCode = 1;
});
