import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { describe, expect, it } from "@rstest/core";
import { AuthOrchestrationReadScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_PREVIEW_OBSERVATION_HEADER,
  PluginPreviewError,
} from "@t3tools/contracts/pluginPreview";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { layerBrowserApiCors } from "../http.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as FeaturePreviewHttp from "./FeaturePreviewHttp.ts";

const url =
  "https://remote.example/api/plugin-preview/frame?environmentId=environment&threadId=thread&sessionId=session&incarnation=incarnation&wsTicket=private";
const desktopOrigin = "t3code-dev://app";

function fixture(
  options: {
    scopes?: ReadonlyArray<AuthEnvironmentScope>;
    missingCredential?: boolean;
    frame?: FeaturePreviews.FeaturePreviews["Service"]["frame"];
    invalidated?: Promise<void>;
  } = {},
) {
  let captures = 0;
  const audiences: unknown[] = [];
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      devUrl: new URL("http://127.0.0.1:5733"),
    })),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-http-" })));
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(SqlitePersistence.layerMemory),
  );
  const unexpected = (): never => {
    throw new Error("HTTP viewers can only read frames");
  };
  const app = HttpRouter.toWebHandler(
    FeaturePreviewHttp.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.effect(
            EnvironmentAuth.EnvironmentAuth,
            Effect.map(EnvironmentAuth.EnvironmentAuth, (real) => ({
              ...real,
              authenticateWebSocketUpgrade: (_request, audience) => {
                audiences.push(audience);
                return options.missingCredential
                  ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
                  : Effect.succeed({
                      sessionId: AuthSessionId.make("session"),
                      subject: "test",
                      method: "bearer-access-token",
                      scopes: options.scopes ?? [AuthOrchestrationReadScope],
                    });
              },
            })),
          ),
          Layer.effect(
            SessionStore.SessionStore,
            Effect.map(SessionStore.SessionStore, (real) => ({
              ...real,
              cookieName: "preview-test-session",
              legacyCookieName: undefined,
              awaitInvalidation: () =>
                options.invalidated ? Effect.promise(() => options.invalidated!) : Effect.never,
            })),
          ),
          Layer.succeed(FeaturePreviews.FeaturePreviews, {
            previewEvents: unexpected,
            nativeInputRequests: unexpected,
            bind: unexpected,
            register: unexpected,
            watch: unexpected,
            bindDelivery: unexpected,
            click: unexpected,
            stop: unexpected,
            stopThread: unexpected,
            endNativeInput: Effect.die("HTTP viewers can only read frames"),
            readiness: unexpected,
            frame:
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
          }),
        ).pipe(Layer.provide(layerAuth)),
      ),
      Layer.provide(layerBrowserApiCors),
      Layer.provide(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
    { disableLogger: true },
  );
  return { ...app, captures: () => captures, audiences, [Symbol.asyncDispose]: app.dispose };
}
describe("authenticated plugin preview image route", () => {
  it("requires media credentials and read scope before capturing", async () => {
    for (const options of [{ missingCredential: true }, { scopes: [] }]) {
      await using app = fixture(options);
      const response = await app.handler(new Request(url, { headers: { origin: desktopOrigin } }));
      expect(response.status).toBe(options.missingCredential ? 401 : 403);
      expect(response.headers.get(PLUGIN_PREVIEW_OBSERVATION_HEADER)).toBeNull();
      expect(app.captures()).toBe(0);
      expect(app.audiences).toEqual(["media"]);
    }
  });
  it("exposes a non-cacheable frame and its observation to the desktop renderer", async () => {
    await using app = fixture();
    const response = await app.handler(new Request(url, { headers: { origin: desktopOrigin } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(desktopOrigin);
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    expect(new Set(response.headers.get("access-control-expose-headers")?.split(/,\s*/))).toEqual(
      new Set(["etag", "content-range", "content-encoding", PLUGIN_PREVIEW_OBSERVATION_HEADER]),
    );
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
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(JSON.stringify([...response.headers])).not.toContain("receipt");

    const disallowed = await app.handler(
      new Request(url, { headers: { origin: "https://untrusted.example" } }),
    );
    expect(disallowed.headers.get("access-control-allow-origin")).toBeNull();
  });
  it("terminates a pending media response when the authenticated session is revoked", async () => {
    const entered = Promise.withResolvers<void>();
    const invalidated = Promise.withResolvers<void>();
    let finalized = false;
    await using app = fixture({
      invalidated: invalidated.promise,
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
    const response = app.handler(new Request(url));
    await entered.promise;
    invalidated.resolve();
    expect((await response).status).toBe(401);
    expect(finalized).toBe(true);
  });
  it("fails closed when the plugin is absent or the scoped session has ended", async () => {
    for (const code of ["unavailable", "ended", "invalid-scope"] as const) {
      await using app = fixture({ frame: () => Effect.fail(new PluginPreviewError({ code })) });
      expect((await app.handler(new Request(url))).status).toBe(
        code === "invalid-scope" ? 404 : 410,
      );
    }
  });
});
