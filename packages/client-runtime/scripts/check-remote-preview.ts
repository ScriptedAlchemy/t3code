// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off -- Standalone acceptance CLI for a separately connected viewer.
import * as NodeCrypto from "node:crypto";
import { PluginPreviewSessionInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  createPluginPreviewImageClient,
  type PluginPreviewImageFrame,
} from "../src/preview/pluginPreviewImage.ts";

const decodeSession = Schema.decodeUnknownSync(PluginPreviewSessionInput);

async function check() {
  const [base, environmentId, threadId, sessionId, incarnation, expectedDigest, ...rest] =
    process.argv.slice(2);
  const ticket = process.env.T3_PREVIEW_MEDIA_TICKET;
  if (
    !base ||
    !ticket ||
    !expectedDigest ||
    !/^[a-f0-9]{64}$/.test(expectedDigest) ||
    rest.length !== 0
  )
    throw new Error(
      "Set T3_PREVIEW_MEDIA_TICKET on the viewing client and pass <https-media-base> <environment-id> <thread-id> <session-id> <incarnation> <expected-image-sha256>.",
    );
  const url = new URL(base);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/api/plugin-preview")
  )
    throw new Error("Supply the HTTPS preview media base for the paired execution host.");
  const input = decodeSession({ environmentId, threadId, sessionId, incarnation });
  const received = Promise.withResolvers<PluginPreviewImageFrame>();
  const client = createPluginPreviewImageClient({
    access: {
      httpBase: url.href,
      wsBase: url.href.replace(/^https:/, "wss:"),
      query: { wsTicket: ticket },
      credentials: false,
    },
    input,
    onFrame: received.resolve,
    onStatus: (status) => {
      if (status === "forbidden" || status === "ended")
        received.reject(new Error("The host denied access or the selected preview ended."));
    },
    onUnauthorized: () => received.reject(new Error("The media ticket is no longer accepted.")),
  });
  const deadline = setTimeout(
    () =>
      received.reject(new Error("The remote preview did not return a frame within 20 seconds.")),
    20_000,
  );
  try {
    const { blob, observation } = await received.promise;
    const digest = NodeCrypto.createHash("sha256")
      .update(new Uint8Array(await blob.arrayBuffer()))
      .digest("hex");
    if (digest !== expectedDigest)
      throw new Error("The received image differs from the execution host's expected image.");
    console.log(
      JSON.stringify({
        result: "matched",
        mediaId: observation.mediaId,
        width: observation.width,
        height: observation.height,
        sha256: digest,
      }),
    );
  } finally {
    client.stop();
    clearTimeout(deadline);
  }
}

await check().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Remote preview proof failed.");
  process.exitCode = 1;
});
