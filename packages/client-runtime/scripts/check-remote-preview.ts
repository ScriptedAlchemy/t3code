// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off -- Standalone acceptance CLI for a separately connected viewer.
import * as NodeCrypto from "node:crypto";
import { AuthWebSocketTicketResult, PluginPreviewSessionInput } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  createPluginPreviewImageClient,
  type PluginPreviewImageFrame,
} from "../src/preview/pluginPreviewImage.ts";

const decodeSession = Schema.decodeUnknownSync(PluginPreviewSessionInput);

const decodeTicket = Schema.decodeUnknownSync(AuthWebSocketTicketResult);

async function pair(base: URL, credential: string) {
  const root = base.href.slice(0, -"/api/plugin-preview".length);
  const session = await fetch(root + "/api/auth/browser-session", {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!session.ok) throw new Error("The host refused the pairing credential.");
  const cookies = session.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0])
    .join("; ");
  if (!cookies) throw new Error("The host did not issue a paired browser session.");
  const response = await fetch(root + "/api/auth/websocket-ticket/media", {
    method: "POST",
    redirect: "error",
    headers: { cookie: cookies },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("The host refused to issue a media ticket.");
  return Redacted.value(decodeTicket(await response.json()).ticket);
}

async function check() {
  const [base, environmentId, threadId, sessionId, incarnation, expectedDigest, ...rest] =
    process.argv.slice(2);
  const suppliedTicket = process.env.T3_PREVIEW_MEDIA_TICKET;
  const credential = process.env.T3_PREVIEW_PAIRING_CREDENTIAL;
  if (
    !base ||
    Boolean(suppliedTicket) === Boolean(credential) ||
    !expectedDigest ||
    !/^[a-f0-9]{64}$/.test(expectedDigest) ||
    rest.length !== 0
  )
    throw new Error(
      "Set either T3_PREVIEW_MEDIA_TICKET or T3_PREVIEW_PAIRING_CREDENTIAL on the viewing client and pass <https-media-base> <environment-id> <thread-id> <session-id> <incarnation> <expected-image-sha256>.",
    );
  const url = new URL(base);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/api/plugin-preview")
  )
    throw new Error("Supply the HTTPS preview media base for the paired execution host.");
  const ticket = suppliedTicket || (await pair(url, credential!));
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
        received.reject(new Error("Preview access " + status + "."));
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
