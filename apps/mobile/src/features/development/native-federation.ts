// @effect-diagnostics anyUnknownInErrorContext:off - The federated service contract exposes unknown errors at its boundary.
import { getInstance } from "@module-federation/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import {
  FeatureServiceInvocation,
  FeatureServiceError,
  FeatureServices,
  featureServiceKey,
  type FeatureServiceImplementation,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ComponentType } from "react";
import { Platform } from "react-native";

const remoteName = "t3NativeFixture";
const serviceToken = {
  id: "t3/native-fixture-greeting",
  version: "1",
  scope: "environment",
  target: "native",
} as const;
const decodeFixtureMessage = Schema.decodeUnknownEffect(Schema.String);

type LoadBundle = (url: string) => Promise<void>;
type NativeFederation = {
  readonly t3NativeHost?: { readonly init: Promise<void> };
  __CACHE__?: (fallback: LoadBundle, url: string) => Promise<void>;
};

async function fetchFixture(url: string, init?: RequestInit) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok || (response.url && response.url !== url)) {
      throw new Error(`Fixture request failed (${response.status}): ${url}`);
    }
    // Read the body before releasing the timeout.
    return new Response(await response.text(), { status: response.status });
  } finally {
    clearTimeout(timeout);
  }
}

export async function loadNativeFederationFixture() {
  const instance = getInstance();
  const native = (globalThis as { __FEDERATION__?: { __NATIVE__?: NativeFederation } })
    .__FEDERATION__?.__NATIVE__;
  if (!instance || !native?.t3NativeHost) {
    throw new Error("The native federation host did not initialize.");
  }
  await native.t3NativeHost.init;

  const host = Platform.OS === "android" ? "10.0.2.2" : "127.0.0.1";
  const base = `http://${host}:3110/${Platform.OS}/`;
  const manifestUrl = `${base}mf-manifest.json`;
  native.__CACHE__ ??= async (fallback, url) => {
    const path = url.slice(base.length).split("?")[0];
    if (
      !url.startsWith(base) ||
      (path !== "remoteEntry.bundle" &&
        path !== "exposed/component.bundle" &&
        path !== "exposed/service.bundle")
    ) {
      return fallback(url);
    }
    // Static remotes have no HMR endpoint. Evaluate them in this module's scope to keep
    // the remote Metro prelude's variables separate from the host Metro prelude.
    const source = await (await fetchFixture(url)).text();
    // oxlint-disable-next-line no-eval -- The development fixture serves the Metro container as JS.
    eval(source);
  };
  if (!instance.options.remotes.some(({ name }) => name === remoteName)) {
    instance.registerPlugins([
      {
        name: "t3-native-fixture-fetch",
        fetch: (url, init) => (url === manifestUrl ? fetchFixture(url, init) : undefined),
      },
    ]);
    instance.registerRemotes([{ name: remoteName, entry: manifestUrl }]);
  }

  const [component, service] = await Promise.all([
    instance.loadRemote<{ default: ComponentType }>(`${remoteName}/component`),
    instance.loadRemote<{ featureService: FeatureServiceImplementation }>(`${remoteName}/service`),
  ]);
  if (typeof component?.default !== "function" || !service?.featureService) {
    throw new Error("The fixture did not export its component and service.");
  }
  return {
    Component: component.default,
    message: await callNativeFixtureService(service.featureService),
  };
}

function callNativeFixtureService(service: FeatureServiceImplementation) {
  if (
    service.localId !== "greeting" ||
    featureServiceKey(service.token) !== featureServiceKey(serviceToken) ||
    featureServiceKey(service.definition) !== featureServiceKey(serviceToken) ||
    service.definition.input !== Schema.String ||
    service.definition.output !== Schema.String ||
    !Effect.isEffect(service.acquire)
  ) {
    throw new Error("The fixture service contract is incompatible.");
  }

  return Effect.runPromise(
    Effect.gen(function* () {
      const invoke = yield* Effect.mapError(
        service.acquire,
        () => new FeatureServiceError({ reason: "unavailable" }),
      );
      const result = yield* Effect.mapError(
        invoke("T3 Code"),
        () => new FeatureServiceError({ reason: "provider-error" }),
      );
      return yield* decodeFixtureMessage(result);
    }).pipe(
      Effect.provideService(FeatureServices, {
        resolve: () => Effect.succeed({ status: "absent" }),
      }),
      Effect.provideService(FeatureState, {
        snapshot: {
          pluginId: remoteName,
          namespace: remoteName,
          schemaVersion: 1,
          minimumReaderVersion: 1,
          value: null,
        },
      }),
      Effect.provideService(FeatureServiceInvocation, {
        scope: { type: "environment", environmentId: EnvironmentId.make("native-fixture") },
        principal: { sessionId: "native-fixture" },
        pluginId: remoteName,
        consumerPluginId: "t3NativeHost",
      }),
      Effect.scoped,
    ),
  );
}
