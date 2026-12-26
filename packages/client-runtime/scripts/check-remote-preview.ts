/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- Standalone authenticated preview check.
import * as NodeCrypto from "node:crypto";
import {
  AuthBrowserSessionResult,
  AuthOrchestrationReadScope,
  AuthWebSocketTicketResult,
} from "@t3tools/contracts/auth";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  PLUGIN_PREVIEW_MEDIA_PATH,
  PluginPreviewSessionInput,
} from "@t3tools/contracts/pluginPreview";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  createPluginPreviewImageClient,
  type PluginPreviewImageFrame,
} from "../src/preview/pluginPreviewImage.ts";

const decodeInput = Schema.decodeUnknownSync(PluginPreviewSessionInput);
const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(AuthBrowserSessionResult));
const decodeTicket = Schema.decodeUnknownSync(Schema.toCodecJson(AuthWebSocketTicketResult));
let stage = "configuration";

const fetchPreview = (url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(10_000) });

async function pair(root: string, credential: string) {
  stage = "pairing";
  const session = await fetchPreview(root + "/api/auth/browser-session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ credential }),
  });
  const cookie = session.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  if (!session.ok || !cookie) throw new Error();
  const paired = decodeSession(await session.json());
  const scopes = paired.permissions ?? paired.scopes;
  if (
    !scopes.includes(AuthOrchestrationReadScope) ||
    scopes.some((scope) => !scope.endsWith(":read"))
  )
    throw new Error();

  stage = "media-ticket";
  const ticketResponse = await fetchPreview(root + "/api/auth/websocket-ticket/media", {
    method: "POST",
    headers: { cookie },
  });
  if (!ticketResponse.ok) throw new Error();
  const { ticket } = decodeTicket(await ticketResponse.json());
  return Redacted.value(ticket);
}

async function check() {
  const [base, environmentId, threadId, sessionId, incarnation, digest, ...extra] =
    process.argv.slice(2);
  const { T3_PREVIEW_PAIRING_CREDENTIAL: credential, T3_PREVIEW_MEDIA_TICKET: mediaTicket } =
    process.env;
  const supplied = credential || mediaTicket;
  if (
    !base ||
    !digest ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !supplied ||
    (credential && mediaTicket) ||
    extra.length !== 0
  )
    throw new Error();
  const url = new URL(base);
  const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port !== "";
  if (
    (url.protocol !== "https:" && !loopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith(PLUGIN_PREVIEW_MEDIA_PATH)
  )
    throw new Error();
  const input = decodeInput({ environmentId, threadId, sessionId, incarnation });
  const httpBase = url.href;
  const root = httpBase.slice(0, -PLUGIN_PREVIEW_MEDIA_PATH.length);
  stage = "environment-identity";
  const descriptor = await fetchPreview(root + "/.well-known/t3/environment");
  if (
    !descriptor.ok ||
    decodeDescriptor(await descriptor.json()).environmentId !== input.environmentId
  )
    throw new Error();
  const token = credential ? await pair(root, credential) : supplied;
  stage = "source-frame";
  const deadline = AbortSignal.timeout(20_000);
  let client: ReturnType<typeof createPluginPreviewImageClient> | undefined;
  try {
    const frame = await new Promise<PluginPreviewImageFrame>((resolve, reject) => {
      deadline.addEventListener("abort", () => reject(new Error()), { once: true });
      client = createPluginPreviewImageClient({
        access: {
          httpBase,
          wsBase: httpBase.replace(/^http/, "ws"),
          query: { wsTicket: token },
          credentials: false,
        },
        input,
        fetchFrame: fetchPreview,
        onFrame: resolve,
        onStatus: (status) => {
          if (status !== "connecting" && status !== "live") reject(new Error());
        },
        onUnauthorized: () => reject(new Error()),
      });
    });
    stage = "source-digest";
    const actual = NodeCrypto.createHash("sha256").update(frame.bytes).digest("hex");
    if (actual !== digest) throw new Error();
    console.log(
      JSON.stringify({
        result: "matched",
        mediaId: frame.observation.mediaId,
        width: frame.observation.width,
        height: frame.observation.height,
        sha256: actual,
      }),
    );
  } finally {
    client?.stop();
  }
}

await check().catch(() => {
  console.error("Viewer proof failed at " + stage + ".");
  if (stage === "configuration")
    console.error(
      "Set T3_PREVIEW_PAIRING_CREDENTIAL or T3_PREVIEW_MEDIA_TICKET and pass <https-media-base> <environment-id> <thread-id> <session-id> <incarnation> <expected-image-sha256>.",
    );
  process.exitCode = 1;
});
