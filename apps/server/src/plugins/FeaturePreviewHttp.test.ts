import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  PluginPreviewError,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Redacted from "effect/Redacted";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as FeaturePreviewHttp from "./FeaturePreviewHttp.ts";

const url =
  "https://remote.example/api/plugin-preview/frame?environmentId=environment&threadId=thread&sessionId=session&incarnation=incarnation";
const fixture = Effect.fnUntraced(function* (
  options: {
    scopes?: ReadonlyArray<AuthEnvironmentScope>;
    missingCredential?: boolean;
    frame?: FeaturePreviews.FeaturePreviews["Service"]["frame"];
    use?: "media" | "rpc";
  } = {},
) {
  let captures = 0;
  const context = yield* Layer.build(
    EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-http-" })),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
  const session = yield* auth.issueSession({
    scopes: options.scopes ?? [AuthOrchestrationReadScope],
  });
  const requestUrl = new URL(url);
  if (!options.missingCredential) {
    const ticket = yield* auth.issueWebSocketTicket(session, { use: options.use ?? "media" });
    requestUrl.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
  }
  const app = HttpRouter.toWebHandler(
    FeaturePreviewHttp.layerWithFrame(
      options.frame ??
        (() =>
          Effect.sync(() => {
            captures++;
            return {
              bytes: new Uint8Array([137, 80, 78, 71]),
              contentType: "image/png" as const,
              observation: {
                mediaId: "frame",
                sequence: 1,
                capturedAt: "2026-12-01T00:00:00.000Z",
                width: 1,
                height: 1,
                purpose: "viewer" as const,
              },
              image: {
                bytes: new Uint8Array([137, 80, 78, 71]),
                contentType: "image/png" as const,
                width: 1,
                height: 1,
                capturedAt: "2026-12-01T00:00:00.000Z",
                receipt: "private-adapter-receipt",
              },
            };
          })),
    ).pipe(Layer.provideMerge(Layer.succeedContext(context))),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));
  const request = new Request(requestUrl);
  return {
    request: () => app.handler(request),
    captures: () => captures,
    revoke: auth.revokeSession(session.sessionId),
  };
});
describe("authenticated plugin preview image route", () => {
  it.live("requires media credentials and read scope before capturing", () =>
    Effect.gen(function* () {
      for (const options of [
        { missingCredential: true },
        { scopes: [] },
        { use: "rpc" as const },
      ]) {
        const app = yield* fixture(options);
        const response = yield* Effect.promise(app.request);
        expect(response.status).toBe(options.scopes ? 403 : 401);
        expect(app.captures()).toBe(0);
      }
    }).pipe(Effect.scoped),
  );
  it.live("serves non-cacheable image bytes without adapter receipts", () =>
    Effect.gen(function* () {
      const app = yield* fixture();
      const response = yield* Effect.promise(app.request);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toContain("sandbox");
      expect(
        JSON.parse(decodeURIComponent(response.headers.get(PLUGIN_PREVIEW_OBSERVATION_HEADER)!)),
      ).toEqual({
        mediaId: "frame",
        sequence: 1,
        capturedAt: "2026-12-01T00:00:00.000Z",
        width: 1,
        height: 1,
        purpose: "viewer",
      });
      expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
        new Uint8Array([137, 80, 78, 71]),
      );
      expect(JSON.stringify([...response.headers])).not.toContain("receipt");
    }).pipe(Effect.scoped),
  );
  it.live("terminates a pending media response when the authenticated session is revoked", () =>
    Effect.gen(function* () {
      const entered = Promise.withResolvers<void>();
      let finalized = false;
      const app = yield* fixture({
        frame: () =>
          Effect.sync(entered.resolve).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                finalized = true;
              }),
            ),
          ),
      });
      const response = app.request();
      yield* Effect.promise(() => entered.promise);
      yield* app.revoke;
      expect((yield* Effect.promise(() => response)).status).toBe(401);
      expect(finalized).toBe(true);
    }).pipe(Effect.scoped),
  );
  it.live("fails closed when the plugin is absent or the scoped session has ended", () =>
    Effect.gen(function* () {
      for (const code of ["unavailable", "ended", "invalid-scope"] as const) {
        const app = yield* fixture({
          frame: () => Effect.fail(new PluginPreviewError({ code })),
        });
        expect((yield* Effect.promise(app.request)).status).toBe(
          code === "invalid-scope" ? 404 : 410,
        );
      }
    }).pipe(Effect.scoped),
  );
});
