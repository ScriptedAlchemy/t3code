import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/messageProvenance";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Sse from "effect/encoding/Sse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** The only MCP protocol version a T3 Code `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Calls a linked environment's T3 MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `T3-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      readonly questionCursor?: string | undefined;
      readonly captainClaimId?: string | undefined;
      /** The thread here the call is made for, sent as `T3-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      readonly success: S;
      readonly write?: {
        readonly reserve: Effect.Effect<void, OrchestratorMcpFailure>;
        readonly release: Effect.Effect<void, OrchestratorMcpFailure>;
      };
      /** Feature requests check the original pairing and caller again after the handshake. */
      readonly admit?: (pairingId: string) => Effect.Effect<boolean>;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerMcpClient") {}

/**
 * Set around calls this server makes with no user behind them: neither they nor their handshake
 * renew the link. Only for peers with the `delegationClaims` capability; older ones renew anyway.
 */
export const KeepLinkExpiry = Context.Reference<boolean>("t3/peer/PeerMcpClient/KeepLinkExpiry", {
  defaultValue: () => false,
});

const ToolCallResponse = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Number,
  result: Schema.optional(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
      structuredContent: Schema.optional(Schema.Unknown),
      isError: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const decodeToolCallResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolCallResponse));
const decodeResponseId = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code: OrchestratorMcpFailure.fields.code,
      message: Schema.String,
      nothingWritten: Schema.optional(Schema.Boolean),
    }),
  ),
);

const admissionDenied = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "The linked read is no longer authorized.",
});

/** What is known about a lost transport. `unreachable` names the peer and the addresses that stayed silent. */
const TransportLoss = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("unreachable"),
    label: Schema.String,
    urls: Schema.Array(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("sessionNotStarted") }),
  Schema.Struct({ kind: Schema.Literal("replyLost") }),
  Schema.Struct({
    kind: Schema.Literal("gateway"),
    status: Schema.Number,
    toolRequestSent: Schema.Boolean,
  }),
]);
type TransportLoss = typeof TransportLoss.Type;

const NOT_RUN = "The call did not run there.";
const MAY_HAVE_RUN = "The call may still have run there.";

/** What happened and whether the call can have run there, in words a user reads too. */
const diagnose = (loss: TransportLoss) => {
  switch (loss.kind) {
    case "unreachable":
      return `${PeerLinks.didNotAnswer(loss)} It may be offline or asleep, or its address may have changed, and the call did not run there.`;
    case "sessionNotStarted":
      return `The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. ${NOT_RUN}`;
    case "replyLost":
      return `The connection to the linked environment dropped before its reply arrived. ${MAY_HAVE_RUN}`;
    case "gateway":
      return `The linked environment's address answered HTTP ${loss.status} instead of T3 Code. That is usually a tunnel or proxy in front of it reporting that T3 Code there is down, restarting, or took too long. ${loss.toolRequestSent ? MAY_HAVE_RUN : NOT_RUN}`;
  }
};

/** What the agent that asked should do next. A user is never shown this. */
const advise = (loss: TransportLoss) => {
  if (loss.kind === "unreachable") {
    return "Retrying right away rarely helps: go on with other work and try again later, or tell the user it is unreachable.";
  }
  return loss.kind === "replyLost" || (loss.kind === "gateway" && loss.toolRequestSent)
    ? "Retry a read once. Do not repeat a send or launch unless reading there shows it did not arrive; if you cannot tell, tell the user the outcome is unknown."
    : "Retry once in a moment; if it fails again, tell the user instead of retrying.";
};

/**
 * A lost transport. Its `message` is for the agent that asked: what kind of failure it was,
 * whether the call can have run there, and whether to retry. `diagnosis` is the same without
 * the retry advice, for a user. All stay `orchestration_error`, which `RemoteDelegation`
 * already follows again.
 */
export class PeerTransportFailure extends OrchestratorMcpFailure.extend<PeerTransportFailure>(
  "PeerTransportFailure",
)({ loss: TransportLoss, cause: Schema.optionalKey(Schema.Defect()) }) {
  /** `cause` is the link error behind an unreachable peer; the other losses name no error. */
  static from(loss: TransportLoss, cause?: PeerLinkError) {
    return ToolFailures.atStage(
      new PeerTransportFailure({
        code: "orchestration_error",
        message: `${diagnose(loss)} ${advise(loss)}`,
        loss,
        ...(cause === undefined ? {} : { cause }),
      }),
      loss.kind === "unreachable"
        ? "discovery"
        : loss.kind === "sessionNotStarted"
          ? "handshake"
          : loss.kind === "replyLost"
            ? "reply_lost"
            : loss.toolRequestSent
              ? "gateway_after_send"
              : "gateway_before_send",
    );
  }
  get diagnosis() {
    return diagnose(this.loss);
  }
}
export const isPeerTransportFailure = Schema.is(PeerTransportFailure);

/** The handshake's own transport failure, kept apart from one after the tool request left. */
class PeerSessionNotStarted extends Schema.TaggedError<PeerSessionNotStarted>()(
  "PeerSessionNotStarted",
  { cause: Schema.Defect() },
) {}

/** A 5xx from the peer's address, which says nothing lasting about the link. */
class PeerGatewayError extends Schema.TaggedError<PeerGatewayError>()("PeerGatewayError", {
  status: Schema.Number,
  toolRequestSent: Schema.Boolean,
}) {}

/** A peer link problem, as the agent that asked hears it. */
export const fromLinkError = (error: PeerLinkError) =>
  PeerLinks.isLinkedPeerSilent(error)
    ? // No address answered as this peer, so the token never left.
      PeerTransportFailure.from(
        { kind: "unreachable", label: error.label, urls: error.urls },
        error,
      )
    : ToolFailures.atStage(
        new OrchestratorMcpFailure({
          code:
            error.reason === "unknown_link"
              ? "invalid_request"
              : error.reason === "expired" || error.reason === "incompatible"
                ? "capability_denied"
                : "orchestration_error",
          message: error.message,
        }),
        "discovery",
      );

const readResponse = Effect.fn("PeerMcpClient.readResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
  requestId: number,
) {
  const invalid = ToolFailures.orchestrationFailure(
    "peer_response",
    "The linked environment answered in an unexpected shape.",
  );
  let json: string;
  if (response.headers["content-type"]?.includes("text/event-stream") === true) {
    let pending: Array<string> = [];
    const parser = Sse.makeParser((event) => {
      if (event._tag === "Event") pending.push(event.data);
    });
    // Notifications may precede the response, and the connection may stay open after it.
    const message = yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.mapEffect((chunk) =>
        Effect.suspend(() => {
          if (parser.feed(chunk) !== undefined) return Effect.fail(invalid);
          const events = pending;
          pending = [];
          return Effect.succeed(events);
        }),
      ),
      Stream.flatMap(Stream.fromIterable),
      Stream.filter((data) => {
        const decoded = decodeResponseId(data);
        return Option.isSome(decoded) && decoded.value.id === requestId;
      }),
      Stream.runHead,
    );
    if (Option.isNone(message)) return yield* invalid;
    json = message.value;
  } else {
    json = yield* response.text;
  }
  const decoded = yield* decodeToolCallResponse(json).pipe(Effect.mapError(() => invalid));
  if (decoded.id !== requestId) return yield* invalid;
  return decoded;
});

/** A peer whose links are off, by policy or an older one's Labs beta. Not final: a task there resumes once they are on. */
const linkedEnvironmentsOffThere = ToolFailures.orchestrationFailure(
  "peer_refusal",
  "The linked environment has linked environments turned off, by its organization's policy or, on an older version, in its Settings → Labs.",
);

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, { pairingId: string; sessionId: string }>>(
    new Map(),
  );
  const requestIds = yield* Ref.make(0);

  const post = Effect.fn("PeerMcpClient.post")(function* (
    url: string,
    token: string,
    body: unknown,
    headers: Record<string, string>,
  ) {
    const encoded = yield* encodeRequest(body).pipe(Effect.orDie);
    return yield* peerHttpClient.execute(
      HttpClientRequest.post(`${url}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          ...headers,
        }),
        HttpClientRequest.setBody(HttpBody.text(encoded, "application/json")),
      ),
    );
  });

  // A peer that renews a used link says when it now ends; one that does not sends nothing.
  const recordLinkExpiry = (
    { link, pairingId }: PeerLinks.ResolvedPeerLink,
    headers: Readonly<Record<string, string>>,
  ) =>
    Option.match(
      Option.filter(
        Option.flatMap(
          Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
          DateTime.make,
        ),
        (expiresAt) => !DateTime.Equivalence(expiresAt, link.expiresAt),
      ),
      {
        onNone: () => Effect.void,
        onSome: (expiresAt) => links.recordExpiry(link.environmentId, expiresAt, pairingId),
      },
    );

  const openSession = Effect.fn("PeerMcpClient.openSession")(
    function* (resolved: PeerLinks.ResolvedPeerLink, callHeaders: Record<string, string>) {
      const { url, token } = resolved;
      const initialized = yield* post(
        url,
        token,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-peer", version: "1" },
          },
        },
        callHeaders,
      );
      if (initialized.status === 403) return yield* linkedEnvironmentsOffThere;
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status >= 500) {
        return yield* new PeerGatewayError({ status: initialized.status, toolRequestSent: false });
      }
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* ToolFailures.atStage(
          new OrchestratorMcpFailure({
            code: initialized.status === 401 ? "capability_denied" : "orchestration_error",
            message:
              initialized.status === 401
                ? "The linked environment no longer accepts this link. It may have been revoked there; link it again."
                : `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
          }),
          "handshake",
        );
      }
      yield* recordLinkExpiry(resolved, initialized.headers);
      const notified = yield* post(
        url,
        token,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...callHeaders, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      if (notified.status >= 500) {
        return yield* new PeerGatewayError({ status: notified.status, toolRequestSent: false });
      }
      return sessionId;
    },
    // Only the handshake is bounded: a forwarded tool call may wait for minutes.
    (effect, { url }) =>
      effect.pipe(
        Effect.timeout(PeerLinks.probeTimeout(url)),
        Effect.catchTags({
          HttpClientError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
          TimeoutError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
        }),
      ),
  );

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpClient.call")(
    function* (input) {
      const resolved = yield* links.resolve(input.environmentId);
      const callHeaders = {
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
        ...((yield* KeepLinkExpiry) ? { [McpInvocationContext.KEEP_LINK_EXPIRY_HEADER]: "1" } : {}),
      };
      const senderHeader =
        input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                // Whole code points, so a cut never leaves half an emoji for encodeURIComponent.
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                // encodeURIComponent throws on an unpaired surrogate, which a title can hold.
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
            };
      // The peer keeps the name this environment paired with; this one follows a rename.
      const labelHeader = {
        [McpInvocationContext.LINK_LABEL_HEADER]: encodeURIComponent(
          `${PeerLinks.LINK_CLIENT_NAME_PREFIX}${(yield* environment.getDescriptor).label}`.toWellFormed(),
        ),
      };
      const sessionKey = `${input.environmentId} ${resolved.url}`;
      const requestId = yield* Ref.updateAndGet(requestIds, (previous) => previous + 1);
      const callOnce = Effect.fnUntraced(function* (sessionId: string) {
        if (input.admit && !(yield* input.admit(resolved.pairingId))) return yield* admissionDenied;
        // Nothing before this point can have sent a tool request. Once sent,
        // keep the reservation across a crash or any ambiguous transport error.
        if (input.write) yield* input.write.reserve;
        return yield* post(
          resolved.url,
          resolved.token,
          {
            jsonrpc: "2.0",
            id: requestId,
            method: "tools/call",
            params: { name: input.tool, arguments: input.arguments },
          },
          {
            ...callHeaders,
            ...senderHeader,
            ...(input.questionCursor === undefined
              ? {}
              : { [McpInvocationContext.QUESTION_CURSOR_HEADER]: input.questionCursor }),
            ...(input.captainClaimId === undefined
              ? {}
              : { [McpInvocationContext.CAPTAIN_CLAIM_HEADER]: input.captainClaimId }),
            ...labelHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": PROTOCOL_VERSION,
          },
        );
      });
      // Never send a replacement pairing through an earlier credential's initialized session.
      const initialize = openSession(resolved, callHeaders).pipe(
        Effect.tap((sessionId) =>
          Ref.update(sessions, (current) =>
            new Map(current).set(sessionKey, { pairingId: resolved.pairingId, sessionId }),
          ),
        ),
      );
      const existing = (yield* Ref.get(sessions)).get(sessionKey);
      const sessionId =
        existing?.pairingId === resolved.pairingId ? existing.sessionId : yield* initialize;
      let response = yield* callOnce(sessionId);
      if (response.status === 404) {
        if (input.write) yield* input.write.release;
        response = yield* callOnce(yield* initialize);
      }
      if (
        input.write &&
        (response.status === 401 || response.status === 403 || response.status === 404)
      )
        yield* input.write.release;
      if (response.status === 401) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        });
      }
      if (response.status === 403) return yield* linkedEnvironmentsOffThere;
      if (response.status >= 500) {
        return yield* new PeerGatewayError({ status: response.status, toolRequestSent: true });
      }
      if (response.status !== 200) {
        return yield* ToolFailures.orchestrationFailure(
          "peer_response",
          `The linked environment answered HTTP ${response.status}.`,
        );
      }
      yield* recordLinkExpiry(resolved, response.headers);
      const body = yield* readResponse(response, requestId);
      if (body.error !== undefined) {
        return Result.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: body.error.message }),
        );
      }
      if (body.result === undefined) {
        return yield* ToolFailures.orchestrationFailure(
          "peer_response",
          "The linked environment returned no result.",
        );
      }
      const text = body.result.content.map((part) => part.text ?? "").join("");
      if (body.result.isError === true) {
        // A refusal keeps the peer's own code, so the agent sees why it was refused.
        const refused = decodeFailure(text);
        // A peer that tracks its writes says so. Older peers prove nothing was
        // written only by these typed admission failures.
        if (input.write && Option.isSome(refused)) {
          const { nothingWritten, code } = refused.value;
          if (
            nothingWritten === true ||
            (nothingWritten === undefined &&
              [
                "capability_denied",
                "model_unavailable",
                "provider_unavailable",
                "thread_not_found",
                "runtime_mode_escalation_denied",
                "interaction_mode_escalation_denied",
                "delegation_denied",
                "thread_not_sendable",
                "parent_not_active",
                "thread_credential_required",
              ].includes(code))
          )
            yield* input.write.release;
        }
        return Result.fail(
          refused._tag === "Some"
            ? ToolFailures.atStage(
                new OrchestratorMcpFailure({
                  code: refused.value.code,
                  message: refused.value.message,
                }),
                "peer_refusal",
              )
            : ToolFailures.orchestrationFailure(
                "peer_refusal",
                text || "The linked environment refused the call.",
              ),
        );
      }
      const success = input.success;
      const decoded =
        body.result.structuredContent === undefined
          ? Schema.decodeEffect(Schema.fromJsonString(success))(text)
          : Schema.decodeEffect(success)(body.result.structuredContent);
      return yield* decoded.pipe(
        Effect.map(Result.succeed),
        Effect.mapError(() =>
          ToolFailures.orchestrationFailure(
            "peer_response",
            "The linked environment's answer did not match this version. Update both environments.",
          ),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapError((error) =>
          // Listing checks again whether the peer answers, so a stored
          // "did not answer" would only outlast the peer waking up.
          error === admissionDenied ||
          error._tag === "HttpClientError" ||
          error._tag === "PeerSessionNotStarted" ||
          error._tag === "PeerGatewayError" ||
          (error._tag === "PeerLinkError" && error.reason === "unreachable")
            ? Effect.void
            : links.recordOutcome(input.environmentId, { error: error.message }),
        ),
        // A refusal is still an answer: the link works, so only this call fails.
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        Effect.catchTags({
          PeerLinkError: (error) => Effect.fail(fromLinkError(error)),
          // The peer answered the reachability check, then no session started.
          PeerSessionNotStarted: () =>
            Effect.fail(PeerTransportFailure.from({ kind: "sessionNotStarted" })),
          // A 5xx is mostly a tunnel or proxy speaking for a peer behind it, such as Cloudflare's 524.
          PeerGatewayError: ({ status, toolRequestSent }) =>
            Effect.fail(PeerTransportFailure.from({ kind: "gateway", status, toolRequestSent })),
          // Past the handshake, so the tool request left before the transport dropped.
          HttpClientError: () => Effect.fail(PeerTransportFailure.from({ kind: "replyLost" })),
        }),
        Effect.flatMap(Effect.fromResult),
      ),
  );

  return PeerMcpClient.of({ call });
});

export const layer = Layer.effect(PeerMcpClient, make);
