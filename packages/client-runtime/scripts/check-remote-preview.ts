/// <reference types="node" />
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- Disposable loopback proof child.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import {
  AuthBrowserSessionResult,
  AuthOrchestrationReadScope,
  AuthWebSocketTicketResult,
  PLUGIN_PREVIEW_MEDIA_PATH,
  PluginPreviewSessionInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  createPluginPreviewImageClient,
  type PluginPreviewImageFrame,
} from "../src/preview/pluginPreviewImage.ts";

const decodeInput = Schema.decodeSync(Schema.fromJsonString(PluginPreviewSessionInput));
const decodeCredentials = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String, expiredTicket: Schema.String })),
);
const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(AuthBrowserSessionResult));
const decodeTicket = Schema.decodeUnknownSync(Schema.toCodecJson(AuthWebSocketTicketResult));
let stage = "configuration";

async function check() {
  const [origin, request, mediaId, digest] = process.argv.slice(2);
  if (!origin || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin) || !request || !mediaId || !digest)
    throw new Error();
  const input = decodeInput(request);
  const { credential, expiredTicket } = decodeCredentials(NodeFS.readFileSync(0, "utf8"));
  const httpBase = origin + PLUGIN_PREVIEW_MEDIA_PATH;
  const fetchFixture = (url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, redirect: "error", signal: init.signal ?? AbortSignal.timeout(5_000) });

  stage = "pairing";
  const session = await fetchFixture(origin + "/api/auth/browser-session", {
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
  if (scopes.length !== 1 || scopes[0] !== AuthOrchestrationReadScope) throw new Error();

  stage = "media-ticket";
  const ticketResponse = await fetchFixture(origin + "/api/auth/websocket-ticket/media", {
    method: "POST",
    headers: { cookie },
  });
  if (!ticketResponse.ok) throw new Error();
  const { ticket } = decodeTicket(await ticketResponse.json());
  const token = Redacted.value(ticket);
  const expectStatus = async (selected: typeof input, wsTicket: string, status: number) => {
    const query = new URLSearchParams({ ...selected, wsTicket });
    const response = await fetchFixture(httpBase + "/frame?" + query);
    await response.body?.cancel();
    if (response.status !== status) throw new Error();
  };

  stage = "wrong-thread";
  await expectStatus({ ...input, threadId: ThreadId.make("other-paired-thread") }, token, 404);
  stage = "stale-incarnation";
  await expectStatus({ ...input, incarnation: "stale-incarnation" }, token, 404);
  stage = "expired-ticket";
  await expectStatus(input, expiredTicket, 401);

  stage = "source-frame";
  const deadline = AbortSignal.timeout(5_000);
  let client: ReturnType<typeof createPluginPreviewImageClient> | undefined;
  try {
    const frame = await new Promise<PluginPreviewImageFrame>((resolve, reject) => {
      deadline.addEventListener("abort", () => reject(new Error()), { once: true });
      client = createPluginPreviewImageClient({
        access: {
          httpBase,
          wsBase: httpBase.replace(/^http:/, "ws:"),
          query: { wsTicket: token },
          credentials: false,
        },
        input,
        fetchFrame: fetchFixture,
        onFrame: resolve,
        onStatus: (status) => {
          if (status !== "connecting" && status !== "live") reject(new Error());
        },
        onUnauthorized: () => reject(new Error()),
      });
    });
    const actual = NodeCrypto.createHash("sha256").update(frame.bytes).digest("hex");
    if (actual !== digest || frame.observation.mediaId !== mediaId) throw new Error();
  } finally {
    client?.stop();
  }
}

await check().catch(() => {
  console.error("Viewer proof failed at " + stage + ".");
  process.exitCode = 1;
});
