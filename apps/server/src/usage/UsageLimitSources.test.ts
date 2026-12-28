// oxlint-disable effecttsgo/node-builtin-import -- a plain loopback server stands in for a CPA hub.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "effect-rstest";
import { AuthSessionId, EnvironmentId, RpcClientId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  UsageLimitSourceError,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  ServerConfigStreamEvent,
  applyUsageLimitSourceCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ProviderPluginRelease, ProviderPluginSelection } from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type {
  UsageLimitSourceImplementation,
  UsageLimitSourceReader,
} from "@t3tools/plugin-api/usage-limit-source";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeHttp from "node:http";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import { loadProviderPlugins, type UsageLimitSourceClaim } from "../plugins/providerPlugins.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamEvent);

const layerEmptySecretResolver = Layer.succeed(
  SecretResolver.SecretResolver,
  SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) => Effect.succeed(references.map(() => undefined)),
    invalidate: () => Effect.void,
  }),
);

const layerBackgroundPolicy = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);

const unusedHttp = HttpClient.make(() => Effect.die("unexpected request"));
const claimFor = (read: UsageLimitSourceReader["read"]) =>
  new Map([
    [
      "cliproxy" as const,
      {
        pluginId: "example/cpa",
        implementation: {
          kind: "cliproxy" as const,
          make: () => Effect.succeed({ read }),
        },
      },
    ],
  ]);

const withReader = (read: UsageLimitSourceReader["read"]) =>
  Effect.provideService(ProviderDriverCatalog.ProviderDriverCatalog, {
    ...ProviderDriverCatalog.ProviderDriverCatalog.defaultValue(),
    usageLimitSources: claimFor(read),
  });

const layerUsageTestEnv = (
  overrides: Parameters<typeof ServerSettings.layerTest>[0],
  httpClient: HttpClient.HttpClient,
  secretResolver: Layer.Layer<SecretResolver.SecretResolver> = layerEmptySecretResolver,
) =>
  Layer.mergeAll(
    layerBackgroundPolicy,
    secretResolver,
    Layer.succeed(HttpClient.HttpClient, httpClient),
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(ServerSettings.layerTest(overrides)));

it.effect("keeps malformed source URLs encodable for config subscribers", () =>
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const snapshots = yield* sources.current;
    expect(snapshots.map((source) => source.label)).toEqual([
      "local-hub",
      "opaque-hub",
      "Named hub",
      "hub.test:8317",
      "Usage limit source",
    ]);
    // Only an http(s) hub URL names an endpoint an agent can be sent to.
    expect(snapshots.map((source) => source.origin)).toEqual([
      undefined,
      undefined,
      undefined,
      "https://hub.test:8317",
      undefined,
    ]);
    expect(snapshots[3]?.endpoint).toBe("https://hub.test:8317/team-a");
    expect(() =>
      encodeConfigEvent({
        version: 1,
        type: "usageLimitSourcesUpdated",
        payload: { sources: snapshots },
      }),
    ).not.toThrow();
    expect(snapshots.every((source) => source.error === "No management key configured.")).toBe(
      true,
    );
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("local-hub")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("opaque-hub")]: {
              kind: "cliproxy",
              url: "file:///tmp/hub",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("named-hub")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              label: "Named hub",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make("valid-hub")]: {
              kind: "cliproxy",
              url: "https://hub.test:8317/team-a/management.html",
              managementKey: "",
              enabled: true,
            },
            [UsageLimitSourceId.make(" ")]: {
              kind: "cliproxy",
              url: "localhost:8317",
              managementKey: "",
              enabled: true,
            },
          },
        },
        HttpClient.make(() => Effect.die("Unexpected network request")),
      ),
    ),
  ),
);

it.effect("publishes validated HTTP quotas as display-only accounts", () => {
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const accounts = [
    { id: "account", label: "External plan", providerInstanceId: "work-codex", windows: [window] },
  ];
  let usedPercent = 35;
  let oversized = false;
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(url.href).toBe("https://quota.test/v1");
      expect(request.headers.authorization).toBe("Bearer test-token");
      return HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    version: 1,
                    accounts: [{ ...accounts[0], windows: [{ ...window, usedPercent }] }],
                  }),
                ),
              );
              if (oversized) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
              controller.close();
            },
          }),
        ),
      );
    }),
  );
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make;
    yield* sources.refresh;
    const [snapshot] = yield* sources.current;
    expect(snapshot).toMatchObject({ kind: "http", accounts: [], quotaAccounts: accounts });
    expect(snapshot?.origin).toBeUndefined();
    // The token may scope the dataset, so this source is never shared across environments.
    expect(snapshot?.endpoint).toBeUndefined();
    usedPercent = 101;
    yield* sources.refresh;
    const [failed] = yield* sources.current;
    expect(failed).toMatchObject({ accounts: [], error: "Could not read the HTTP quota source." });
    expect(failed?.quotaAccounts).toBeUndefined();
    usedPercent = 35;
    oversized = true;
    yield* sources.refresh;
    expect((yield* sources.current)[0]).toMatchObject({
      accounts: [],
      error: "Could not read the HTTP quota source.",
    });
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
});

const countHttpQuotaReadsAfterProfileSwitch = (
  from: "performance" | "battery-saver",
  to: "performance" | "battery-saver",
) => {
  let requests = 0;
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          version: 1,
          accounts: [
            {
              id: "account",
              label: "External plan",
              windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 }],
            },
          ],
        }),
      );
    }),
  );
  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* backgroundPolicy.reportClientActivity(
      AuthSessionId.make("session-1"),
      RpcClientId.make(1),
      {
        clientId: "test-client",
        clientKind: "web",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        scopes: [{ type: "provider-status" }],
        ttlMs: 120_000,
        observedAt: yield* DateTime.now,
      },
    );
    const updates = yield* Queue.unbounded<ServerSettingsValue>();
    const seen = yield* Queue.unbounded<void>();
    const select = (profile: "performance" | "battery-saver") =>
      settings.updateSettings({ backgroundActivity: { profile, schemaVersion: 1, overrides: {} } });
    yield* select(from);
    const sources = yield* UsageLimitSources.make.pipe(
      Effect.provideService(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          ...settings,
          subscribeChanges: Effect.succeed(
            Stream.fromQueue(updates).pipe(Stream.tap(() => Queue.offer(seen, undefined))),
          ),
        }),
      ),
    );
    yield* sources.streamChanges.pipe(
      Stream.filter((rows) => rows.length > 0),
      Stream.runHead,
    );
    yield* TestClock.adjust("10 seconds");
    yield* Queue.offer(updates, yield* select(to));
    yield* Queue.take(seen);
    yield* TestClock.adjust("65 seconds");
    return requests;
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("quota")]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "test-token",
              enabled: true,
            },
          },
        },
        client,
      ),
    ),
  );
};

it.effect.each([
  {
    name: "moves to the shorter interval when the profile speeds up",
    // Battery Saver (15 min) to Performance (1 min) at 10s: the next read lands by 75s.
    from: "battery-saver" as const,
    to: "performance" as const,
    expected: 2,
  },
  {
    name: "drops the old shorter timer when the profile slows down",
    // Performance to Battery Saver at 10s: the old one-minute timer must not read at 60s.
    from: "performance" as const,
    to: "battery-saver" as const,
    expected: 1,
  },
])("an HTTP quota refresh $name", ({ from, to, expected }) =>
  Effect.gen(function* () {
    expect(yield* countHttpQuotaReadsAfterProfileSwitch(from, to)).toBe(expected);
  }),
);

it.effect("reads a management key from its secret provider", () => {
  const authorizations: Array<string> = [];
  const keySource = (reference: string) => ({
    provider: SecretProviderId.make("homelab"),
    reference,
  });
  return Effect.gen(function* () {
    const sources = yield* UsageLimitSources.make.pipe(
      withReader(({ managementKey }) =>
        Effect.sync(() => {
          authorizations.push(managementKey);
          return { accounts: [], unreadProviders: [] };
        }),
      ),
    );
    const snapshots = yield* sources.streamChanges.pipe(
      Stream.filter((next) => next.length > 0),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
    );
    expect(snapshots.map(({ id, error }) => ({ id, error }))).toEqual([
      { id: "resolved-hub", error: undefined },
      {
        id: "unresolved-hub",
        error: "Could not read the management key from its secret provider.",
      },
    ]);
    expect(authorizations).toEqual(["resolved-key"]);
  }).pipe(
    Effect.provide(
      layerUsageTestEnv(
        {
          usageLimitSources: {
            [UsageLimitSourceId.make("resolved-hub")]: {
              kind: "cliproxy",
              url: "https://resolved.test",
              managementKey: keySource("cliproxy#key"),
              enabled: true,
            },
            [UsageLimitSourceId.make("unresolved-hub")]: {
              kind: "cliproxy",
              url: "https://unresolved.test",
              managementKey: keySource("missing#key"),
              enabled: true,
            },
          },
        },
        unusedHttp,
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            label: (provider) => Effect.succeed(provider),
            read: (references) =>
              Effect.succeed(
                references.map((reference) =>
                  reference.reference === "cliproxy#key" ? "resolved-key" : undefined,
                ),
              ),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
  );
});

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 3_600_000));
const spent = (id: string, hours: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent: 100,
  resetsAt: at(hours),
});
const hub = (
  accounts: ReadonlyArray<{
    driver?: string;
    models?: ReadonlyArray<string>;
    windows?: ReadonlyArray<ServerProviderUsageWindow>;
    unavailable?: true;
  }>,
): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy",
  label: "hub",
  checkedAt: at(0),
  accounts: accounts.map((account, index) => ({
    id: `account-${index}`,
    driver: ProviderDriverKind.make(account.driver ?? "claudeAgent"),
    ...(account.models ? { models: account.models } : {}),
    usageLimits: {
      checkedAt: at(0),
      windows: account.windows ?? [],
      ...(account.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  })),
});

it.each([
  {
    name: "earliest refill when every account is spent, each at its latest spent window",
    accounts: [
      { windows: [spent("five_hour", 1), spent("seven_day", 3)] },
      { windows: [spent("five_hour", 2)] },
      { driver: "codex", windows: [] },
    ],
    model: "claude-haiku-5-5",
    expected: at(2),
  },
  {
    name: "unknown while an account still has room",
    accounts: [{ windows: [spent("five_hour", 1)] }, { windows: [] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown while an account could not be read",
    accounts: [{ windows: [spent("five_hour", 1)] }, { unavailable: true as const }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "unknown when a spent window has no reset",
    accounts: [{ windows: [{ ...spent("five_hour", 1), resetsAt: undefined }] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window does not block another model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-haiku-5-5",
    expected: null,
  },
  {
    name: "a model-scoped weekly window blocks its own model",
    accounts: [{ windows: [spent("seven_day_fable", 5)] }],
    model: "claude-fable-5-2",
    expected: at(5),
  },
  // regression: #30778 only the accounts the hub routes the model to can refill it
  {
    name: "an account of another driver the hub routes the model to counts",
    accounts: [
      { driver: "codex", models: ["gpt-5.6-sol"], windows: [spent("five_hour", 3)] },
      { models: ["claude-sonnet-4-6"], windows: [] },
    ],
    model: "gpt-5.6-sol",
    expected: at(3),
  },
])("hub pool reset: $name", ({ accounts, model, expected }) => {
  expect(
    UsageLimitSources.hubPoolResetAt(
      [hub(accounts)],
      ProviderDriverKind.make("claudeAgent"),
      model,
      NOW,
    ),
  ).toBe(expected);
});

it.effect("the reset fallback refreshes its hub, and a stalled hub cannot hold the failure", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const roomLeft = { ...hub([{ windows: [spent("five_hour", 2)] }]), origin: "http://hub.test" };
    const cached = {
      ...roomLeft,
      accounts: roomLeft.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          windows: account.usageLimits.windows.map((window) => ({ ...window, usedPercent: 99 })),
        },
      })),
    };
    let current: ReadonlyArray<UsageLimitSourceSnapshot> = [cached];
    let refresh: Effect.Effect<void> = Effect.sync(() => {
      current = [roomLeft];
    });
    const lookup = UsageLimitSources.UsageLimitResetFallback.pipe(
      Effect.flatMap((fallback) =>
        fallback.resetAt(ProviderDriverKind.make("claudeAgent"), "http://hub.test", null),
      ),
      Effect.provide(
        UsageLimitSources.layerResetFallback.pipe(
          Layer.provide(
            Layer.succeed(
              UsageLimitSources.UsageLimitSources,
              UsageLimitSources.UsageLimitSources.of({
                current: Effect.sync(() => current),
                refresh: Effect.suspend(() => refresh),
                streamChanges: Stream.empty,
                consumeResetCredit: () => Effect.die("unused"),
              }),
            ),
          ),
        ),
      ),
    );
    // The last poll saw room; the account was spent after it.
    expect(yield* lookup).toBe(at(2));
    current = [cached];
    refresh = Effect.never;
    const stalled = yield* Effect.forkChild(lookup);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stalled)).toBeNull();
  }),
);

it.effect(
  "keeps checkedAt fresh for pooled multi-environment limits on unchanged polls while ignoring unrelated settings edits",
  () => {
    let usedPercent = 35;
    let pollCount = 0;
    const reader: UsageLimitSourceReader["read"] = () =>
      Effect.gen(function* () {
        pollCount += 1;
        return {
          accounts: [
            {
              id: "first.json",
              driver: ProviderDriverKind.make("codex"),
              email: "first@example.com",
              usageLimits: {
                checkedAt: DateTime.formatIso(yield* DateTime.now),
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
              },
            },
          ],
          unreadProviders: [],
        };
      });
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: "management-secret",
        enabled: true,
      },
    };
    const otherEnvironmentProvider = (checkedAt: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "first@example.com", label: "Pro" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 60 }],
      },
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const hubSettings = yield* settings.getSettings;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          withReader(reader),
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        // Wait for the startup refresh to settle before exercising subsequent refreshes and settings edits.
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(35);
        const initialCheckedAt = initial[0]!.checkedAt;
        const peerCheckedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 60_000));
        const expectedRefreshedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW + 120_000));

        const hubEnv = EnvironmentId.make("env-hub");
        const peerEnv = EnvironmentId.make("env-peer");
        const pooledFor = (hubSources: ReadonlyArray<UsageLimitSourceSnapshot>) =>
          collectLimitAccounts(
            new Map([
              [
                hubEnv,
                {
                  entry: { target: { label: "Hub" } },
                  serverConfig: { providers: [], usageLimitSources: hubSources },
                },
              ],
              [
                peerEnv,
                {
                  entry: { target: { label: "Peer" } },
                  serverConfig: { providers: [otherEnvironmentProvider(peerCheckedAt)] },
                },
              ],
            ]),
          );

        // Before the hub re-polls, the peer's newer reading wins.
        expect(pooledFor(initial)[0]?.limits.windows[0]?.usedPercent).toBe(60);

        // A successful hub poll with unchanged quota advances checkedAt so the hub wins again.
        yield* TestClock.adjust("2 minutes");
        yield* sources.refresh;
        const refreshed = yield* Queue.take(emissions);
        const refreshedCheckedAt = refreshed[0]!.checkedAt;
        expect(refreshedCheckedAt).toBe(expectedRefreshedAt);
        expect(refreshedCheckedAt > initialCheckedAt).toBe(true);
        expect((yield* sources.current)[0]?.checkedAt).toBe(refreshedCheckedAt);

        // Applying only the compact check-stamp delta keeps the pooled hub reading freshest.
        const stamps = usageLimitSourceCheckStamps(initial, refreshed);
        const clientSources = applyUsageLimitSourceCheckStamps(initial, stamps);
        expect(pooledFor(clientSources)[0]?.limits.checkedAt).toBe(expectedRefreshedAt);
        expect(pooledFor(clientSources)[0]?.limits.windows[0]?.usedPercent).toBe(35);

        // Unrelated settings edits with structurally identical usageLimitSources do not trigger a poll.
        const pollsBeforeSettingsEdit = pollCount;
        const toggled = yield* settings.updateSettings({
          defaultAutoPull: !hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...toggled,
          usageLimitSources: structuredClone(toggled.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        const restored = yield* settings.updateSettings({
          defaultAutoPull: hubSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...restored,
          usageLimitSources: structuredClone(restored.usageLimitSources),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(pollsBeforeSettingsEdit);

        // A real quota change publishes immediately as the very next stream item.
        usedPercent = 52;
        yield* TestClock.adjust("1 minute");
        yield* sources.refresh;
        const updated = yield* Queue.take(emissions);
        expect(updated[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent).toBe(52);
      }).pipe(Effect.provide(layerUsageTestEnv({ usageLimitSources }, unusedHttp)));
    });
  },
);

it.effect(
  "subscribes to settings changes before the initial getSettings read so edits in flight are not missed",
  () => {
    const addedSettings: ServerSettingsValue = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [UsageLimitSourceId.make("late-hub")]: {
          kind: "cliproxy",
          url: "http://late-hub.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    };
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const changesPubSub = yield* PubSub.unbounded<ServerSettingsValue>();
        const releaseInitialReads = yield* Deferred.make<void>();
        const allInitialReadsStarted = yield* Deferred.make<void>();
        let initialPhase = true;
        let waitingInitialReads = 0;
        let currentSettings: ServerSettingsValue = DEFAULT_SERVER_SETTINGS;

        const sources = yield* UsageLimitSources.make.pipe(
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              getSettings: Effect.suspend(() => {
                // Hold startup getSettings reads (watcher, interval, initial refresh) while an edit lands.
                if (initialPhase) {
                  waitingInitialReads += 1;
                  const notify =
                    waitingInitialReads === 3
                      ? Deferred.succeed(allInitialReadsStarted, undefined)
                      : Effect.void;
                  return notify.pipe(
                    Effect.andThen(Deferred.await(releaseInitialReads)),
                    Effect.as(DEFAULT_SERVER_SETTINGS),
                  );
                }
                return Effect.sync(() => currentSettings);
              }),
              subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            }),
          ),
        );
        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );

        yield* Deferred.await(allInitialReadsStarted);
        // Publish the new source while the watcher's initial getSettings is still in flight.
        initialPhase = false;
        currentSettings = addedSettings;
        yield* PubSub.publish(changesPubSub, addedSettings);
        yield* Deferred.succeed(releaseInitialReads, undefined);

        const snapshots = yield* Queue.take(emissions);
        expect(snapshots.map((source) => source.id)).toEqual(["late-hub"]);
      }).pipe(Effect.provide(layerUsageTestEnv({}, unusedHttp)));
    });
  },
);

it.effect(
  "re-polls secret-backed usage limit sources when secretProviders changes without polling on unrelated settings",
  () => {
    let secretReady = false;
    let pollCount = 0;
    const providerId = SecretProviderId.make("homelab");
    const usageLimitSources = {
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy" as const,
        url: "http://hub.test:8317",
        managementKey: { provider: providerId, reference: "hub-key" },
        enabled: true,
      },
    };
    const reader: UsageLimitSourceReader["read"] = () =>
      Effect.sync(() => {
        pollCount += 1;
        return { accounts: [], unreadProviders: [] };
      });
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
        const settingsPulled = yield* Queue.unbounded<void>();
        const sources = yield* UsageLimitSources.make.pipe(
          withReader(reader),
          Effect.provideService(
            ServerSettings.ServerSettingsService,
            ServerSettings.ServerSettingsService.of({
              ...settings,
              subscribeChanges: Effect.succeed(
                Stream.fromQueue(settingsChanges).pipe(
                  Stream.tap(() => Queue.offer(settingsPulled, undefined)),
                ),
              ),
            }),
          ),
        );

        const emissions = yield* Queue.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        yield* sources.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.length > 0),
          Stream.runForEach((snapshot) => Queue.offer(emissions, snapshot)),
          Effect.forkScoped,
        );
        const initial = yield* Queue.take(emissions);
        expect(initial[0]?.error).toBe(
          "Could not read the management key from its secret provider.",
        );
        expect(pollCount).toBe(0);

        const currentSettings = yield* settings.getSettings;
        const unrelated = yield* settings.updateSettings({
          defaultAutoPull: !currentSettings.defaultAutoPull,
        });
        yield* Queue.offer(settingsChanges, {
          ...unrelated,
          usageLimitSources: structuredClone(unrelated.usageLimitSources),
          secretProviders: structuredClone(unrelated.secretProviders),
        });
        yield* Queue.take(settingsPulled);
        yield* Effect.yieldNow;
        expect(pollCount).toBe(0);

        secretReady = true;
        const withProvider = yield* settings.updateSettings({
          secretProviders: {
            [providerId]: {
              kind: SecretProviderKind.make("vault"),
              label: "Homelab",
              config: { url: "https://vault.test" },
            },
          },
        });
        yield* Queue.offer(settingsChanges, withProvider);
        yield* Queue.take(settingsPulled);
        const recovered = yield* Queue.take(emissions);
        expect(recovered[0]?.error).toBeUndefined();
        expect(pollCount).toBe(1);
      }).pipe(
        Effect.provide(
          layerUsageTestEnv(
            { usageLimitSources },
            unusedHttp,
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                label: (provider) => Effect.succeed(provider),
                read: (references) =>
                  Effect.succeed(
                    references.map(() => (secretReady ? "resolved-secret" : undefined)),
                  ),
                invalidate: () => Effect.void,
              }),
            ),
          ),
        ),
      );
    });
  },
);

describe("installed hub readers", () => {
  const HUB_KEY = "hub-management-canary";
  const hubId = UsageLimitSourceId.make("hub");
  const hubPlugin: ProviderPluginRelease = {
    format: 2,
    pluginId: "example/cpa",
    releaseId: "cpa-v1",
    ...providerHostCompatibility,
    providers: [],
    usageLimitSources: ["cliproxy"],
    artifacts: {
      node: { entry: "http://127.0.0.1:9/node/mf-manifest.json", expose: "./preparation" },
      web: { entry: "http://127.0.0.1:9/web/mf-manifest.json", expose: "./preparation" },
    },
  };
  const remoteModule = (implementation: UsageLimitSourceImplementation) => ({
    providerPlugin: {
      pluginId: hubPlugin.pluginId,
      releaseId: hubPlugin.releaseId,
      hostApiVersion: hubPlugin.hostApiVersion,
      target: "node",
      providers: [],
      usageLimitSources: [implementation],
    },
  });
  const claimsOf = (
    selection: ProviderPluginSelection,
    loader: () => Promise<unknown> = () => Promise.reject(new Error("not loaded")),
    held?: ReadonlyMap<string, string>,
  ) =>
    loadProviderPlugins(selection, loader, [], undefined, held).pipe(
      Effect.map((catalog) => catalog.usageLimitSources),
    );

  const startHub = Effect.gen(function* () {
    const requests: Array<string> = [];
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const listening = NodeHttp.createServer((request, response) => {
          const path = request.url ?? "";
          requests.push(path);
          if (path === "/moved") response.writeHead(302, { location: "/target" });
          response.end(
            path === "/v0/management/auth-files"
              ? JSON.stringify({ files: [{ id: "a.json", auth_index: "a", provider: "other" }] })
              : undefined,
          );
        });
        listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
      }),
      (listening) =>
        Effect.callback<void>((resume) => {
          listening.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { url: `http://127.0.0.1:${port}`, requests };
  });

  const withSources = <A, E>(
    claims: ReadonlyMap<"cliproxy", UsageLimitSourceClaim> | undefined,
    url: string,
    http: HttpClient.HttpClient,
    use: (sources: UsageLimitSources.UsageLimitSources["Service"]) => Effect.Effect<A, E>,
  ) =>
    UsageLimitSources.make.pipe(
      Effect.flatMap((sources) => sources.refresh.pipe(Effect.andThen(use(sources)))),
      Effect.provideService(ProviderDriverCatalog.ProviderDriverCatalog, {
        ...ProviderDriverCatalog.ProviderDriverCatalog.defaultValue(),
        ...(claims ? { usageLimitSources: claims } : {}),
      }),
      Effect.provide(
        layerUsageTestEnv(
          {
            usageLimitSources: {
              [hubId]: { kind: "cliproxy", url, managementKey: HUB_KEY, enabled: true },
            },
          },
          http,
        ),
      ),
    );
  const fetchClient = Effect.service(HttpClient.HttpClient).pipe(
    Effect.provide(FetchHttpClient.layer),
  );

  it.live("an installed plugin reads the configured hub again after a redemption", () =>
    Effect.gen(function* () {
      const url = "https://hub.test";
      const operations: string[] = [];
      const installed: UsageLimitSourceImplementation = {
        kind: "cliproxy",
        make: () =>
          Effect.succeed({
            read: (target) =>
              Effect.sync(() => {
                expect(target).toEqual({ url, managementKey: HUB_KEY });
                operations.push("read");
                return { accounts: [], unreadProviders: [] };
              }),
            consumeResetCredit: (target, accountId, creditId) =>
              Effect.sync(() => {
                expect(target).toEqual({ url, managementKey: HUB_KEY });
                operations.push(accountId, creditId);
                return { outcome: "noCredit" as const };
              }),
          }),
      };
      const claims = yield* claimsOf(
        { format: 1, plugins: [{ enabled: true, release: hubPlugin }] },
        () => Promise.resolve(remoteModule(installed)),
      );
      const { snapshot, redeemed } = yield* withSources(claims, url, unusedHttp, (sources) =>
        Effect.gen(function* () {
          const redeemed = yield* sources.consumeResetCredit({
            sourceId: hubId,
            accountId: "a.json",
            creditId: "credit-1",
          });
          return { snapshot: (yield* sources.current)[0], redeemed };
        }),
      );
      expect(snapshot?.error).toBeUndefined();
      expect(redeemed).toEqual({ outcome: "noCredit" });
      expect(operations.slice(-4)).toEqual(["read", "a.json", "credit-1", "read"]);
    }).pipe(Effect.scoped),
  );

  it.live("the host turns a plugin's provider replies into the usual limit windows", () =>
    Effect.gen(function* () {
      const checkedAt = "2026-01-01T00:00:00.000Z";
      const claims = yield* claimsOf(
        { format: 1, plugins: [{ enabled: true, release: hubPlugin }] },
        () =>
          Promise.resolve(
            remoteModule({
              kind: "cliproxy",
              make: (host) =>
                Effect.succeed({
                  read: () =>
                    Effect.succeed({
                      accounts: [
                        {
                          id: "claude.json",
                          driver: ProviderDriverKind.make("claudeAgent"),
                          usageLimits: host.claudeLimits({
                            checkedAt,
                            rateLimits: {
                              five_hour: { utilization: 10, resets_at: null },
                              seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
                              model_scoped: [
                                { display_name: "Fable", utilization: 80, resets_at: null },
                              ],
                            },
                          }),
                        },
                        {
                          id: "codex.json",
                          driver: ProviderDriverKind.make("codex"),
                          usageLimits: host.codexLimits({
                            checkedAt,
                            planType: "pro",
                            primary: null,
                            secondary: {
                              usedPercent: 78,
                              resetsAt: 4070908800,
                              windowDurationMins: 10080,
                            },
                          }),
                        },
                        {
                          id: "refused.json",
                          driver: ProviderDriverKind.make("codex"),
                          usageLimits: host.unreadableUsageLimits({
                            checkedAt,
                            message: "refused",
                          }),
                        },
                      ],
                      unreadProviders: [],
                    }),
                }),
            }),
          ),
      );
      const snapshot = (yield* withSources(
        claims,
        "https://hub.test",
        unusedHttp,
        (sources) => sources.current,
      ))[0];
      expect(snapshot?.error).toBeUndefined();
      const [claude, codex, refused] = snapshot!.accounts.map((account) => account.usageLimits);
      expect(claude!.windows.map((window) => [window.id, window.usedPercent])).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
      expect(codex!.windows).toMatchObject([
        { id: "secondary", usedPercent: 78, resetsAt: "2099-01-01T00:00:00.000Z" },
      ]);
      expect(refused!.unavailable).toEqual({ reason: "probeFailed", message: "refused" });
    }).pipe(Effect.scoped),
  );

  it.live("an enabled plugin that cannot load is not replaced by T3's own reader", () =>
    Effect.gen(function* () {
      const hub = yield* startHub;
      const claims = yield* claimsOf({
        format: 1,
        plugins: [{ enabled: true, release: hubPlugin }],
      });
      const { snapshot, consume } = yield* withSources(
        claims,
        hub.url,
        yield* fetchClient,
        (sources) =>
          Effect.gen(function* () {
            const consume = yield* Effect.flip(
              sources.consumeResetCredit({ sourceId: hubId, accountId: "a.json", creditId: "c" }),
            );
            return { snapshot: (yield* sources.current)[0], consume };
          }),
      );
      expect(snapshot?.error).toBe(
        "The selected hub reader plugin 'example/cpa' is unavailable on this device.",
      );
      expect(consume.detail).toBe(snapshot?.error);
      expect(hub.requests).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live("T3 reads the hub itself without a plugin, and while one is disabled or waiting", () =>
    Effect.gen(function* () {
      const hub = yield* startHub;
      const http = yield* fetchClient;
      const none = yield* claimsOf({ format: 1, plugins: [] });
      const disabled = yield* claimsOf({
        format: 1,
        plugins: [{ enabled: false, release: hubPlugin }],
      });
      // A new source waits for permission, and its code must not load meanwhile.
      const waiting = yield* claimsOf(
        { format: 1, plugins: [{ enabled: true, release: hubPlugin }] },
        () => Promise.reject(new Error("loaded while held")),
        new Map([[hubPlugin.pluginId, "Waits for your permission."]]),
      );
      for (const claims of [undefined, none, disabled, waiting]) {
        const snapshot = (yield* withSources(
          claims,
          hub.url,
          http,
          (sources) => sources.current,
        ))[0];
        expect(snapshot).toMatchObject({ accounts: [], unreadProviders: ["other"] });
        expect(snapshot?.error).toBeUndefined();
        expect([...new Set(hub.requests.splice(0))]).toEqual(["/v0/management/auth-files"]);
      }
    }).pipe(Effect.scoped),
  );

  it.live("the host refuses redirects for plugin hub requests", () =>
    Effect.gen(function* () {
      const hub = yield* startHub;
      const claims = yield* claimsOf(
        { format: 1, plugins: [{ enabled: true, release: hubPlugin }] },
        () =>
          Promise.resolve(
            remoteModule({
              kind: "cliproxy",
              make: () =>
                Effect.map(HttpClient.HttpClient, (client) => ({
                  read: ({ url }) =>
                    client.get(url).pipe(
                      Effect.as({ accounts: [], unreadProviders: [] }),
                      Effect.mapError((error) => new UsageLimitSourceError({ detail: error._tag })),
                    ),
                })),
            }),
          ),
      );
      const snapshot = (yield* withSources(
        claims,
        hub.url + "/moved",
        yield* fetchClient,
        (sources) => sources.current,
      ))[0];
      expect(snapshot?.error).toBe("HttpClientError");
      expect(snapshot?.accounts).toEqual([]);
      expect(hub.requests).toEqual(["/moved"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [
      "an error that names the key",
      (hub: { managementKey: string }) =>
        Effect.fail(new UsageLimitSourceError({ detail: `refused ${hub.managementKey}` })),
      "The hub reader failed.",
    ],
    [
      "a reading that names the key",
      (hub: { managementKey: string }) =>
        Effect.succeed({
          accounts: [
            {
              id: "a.json",
              driver: ProviderDriverKind.make("codex"),
              usageLimits: {
                checkedAt: "2026-01-01T00:00:00.000Z",
                windows: [],
                unavailable: { reason: "probeFailed", message: `key=${hub.managementKey}` },
              },
            },
          ],
          unreadProviders: [],
        }),
      "The hub reader returned the management key, so its result was withheld.",
    ],
    ["a defect", () => Effect.die(new Error(`crash ${HUB_KEY}`)), "The hub reader failed."],
    [
      "an invalid reading",
      () => Effect.succeed({ accounts: [{ id: "" }], unreadProviders: [] }),
      "The hub reader failed.",
    ],
  ] as const)("the host withholds %s from a plugin reader", ([, read, expected]) =>
    Effect.gen(function* () {
      const snapshot = (yield* withSources(
        claimFor(read as UsageLimitSourceReader["read"]),
        "http://hub.test",
        unusedHttp,
        (sources) => sources.current,
      ))[0];
      expect(snapshot?.error).toBe(expected);
      expect(JSON.stringify(snapshot)).not.toContain(HUB_KEY);
    }),
  );

  it.effect("a plugin reader that fails to start leaves its hubs unavailable", () =>
    Effect.gen(function* () {
      const claims = new Map([
        [
          "cliproxy" as const,
          {
            pluginId: hubPlugin.pluginId,
            implementation: {
              kind: "cliproxy" as const,
              make: () => Effect.die(new Error("broken build")),
            },
          },
        ],
      ]);
      const snapshot = (yield* withSources(
        claims,
        "http://hub.test",
        unusedHttp,
        (sources) => sources.current,
      ))[0];
      expect(snapshot?.error).toBe(
        "The selected hub reader plugin 'example/cpa' is unavailable on this device.",
      );
    }),
  );

  it.effect("the host deadline ends a plugin read that never answers", () =>
    Effect.gen(function* () {
      const fiber = yield* withSources(
        claimFor(() => Effect.never),
        "http://hub.test",
        unusedHttp,
        (sources) => sources.current,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 minutes");
      const snapshot = (yield* Fiber.join(fiber))[0];
      expect(snapshot?.error).toBe("The hub did not answer in time.");
    }),
  );
});
