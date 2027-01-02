import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TextGenerationError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureTaskClaim } from "@t3tools/plugin-api/feature-domain";
import type { FeatureProviderSelection } from "@t3tools/plugin-api/feature-generation";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { FeatureGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as Registry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as FeatureProviders from "../../textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../../textGeneration/TextGenerators.ts";
import * as GenerationPort from "../GenerationPort.ts";
import migrateDispatches from "../../persistence/FederationMigrations/153_FeatureProviderDispatches.ts";

export const GENERATOR_ID: ProviderInstanceId = ProviderInstanceId.make("local-fake-generator");
const PROVIDER_ID: ProviderInstanceId = ProviderInstanceId.make("local-fake-provider");
export const PROVIDER_CHOICE: FeatureProviderSelection = {
  instanceId: PROVIDER_ID,
  model: "local-model",
  revision: "local-revision-1",
};

export const claim: FeatureTaskClaim = {
  taskId: "generation-task",
  commandId: "generation-command",
  workerId: "generation-worker",
  claimId: "generation-claim",
  attempt: 1,
  pluginId: "generation-plugin",
  domainId: "generation-domain",
  generation: "generation-1",
  scope: {
    environmentId: EnvironmentId.make("generation-environment"),
    projectId: ProjectId.make("generation-project"),
    threadId: ThreadId.make("generation-thread"),
  },
};

export type ProviderDispatch = Parameters<
  FeatureProviders.FeatureProviders["Service"]["generate"]
>[0];

type GeneratorRequest = TextGenerationOperations.Request<Schema.Top, "generateFeature">;

export class GenerationIsolationHarness extends Context.Service<
  GenerationIsolationHarness,
  {
    readonly generatorRuns: Effect.Effect<ReadonlyArray<GeneratorRequest>>;
    readonly providerRuns: Effect.Effect<ReadonlyArray<ProviderDispatch>>;
    readonly dispatchCount: Effect.Effect<number>;
  }
>()("t3/plugins/testing/GenerationIsolation.fixture/GenerationIsolationHarness") {}

const PROJECT_ROOT = "/generation-project-root";
type SourceThread = Pick<
  OrchestrationV2ThreadShell,
  "projectId" | "deletedAt" | "worktreePath" | "updatedAt"
>;
export const sourceThread: SourceThread = {
  projectId: claim.scope.projectId,
  deletedAt: null,
  worktreePath: null,
  updatedAt: DateTime.makeUnsafe(0),
};

const ENABLED = { pluginGeneration: { [claim.pluginId]: { enabled: true } } };

type TurnItem = OrchestrationV2ProjectedTurnItem["item"];
type HistoryItem =
  | Pick<Extract<TurnItem, { type: "user_message" }>, "type" | "text" | "textOmitted">
  | Pick<
      Extract<TurnItem, { type: "assistant_message" | "reasoning" }>,
      "type" | "text" | "textOmitted" | "streaming"
    >;

export interface SourceOptions {
  readonly thread?: () => SourceThread | null;
  readonly messages?: () => ReadonlyArray<HistoryItem>;
  readonly git?: VcsProcess.VcsProcess["Service"]["run"];
  readonly beforeProjectRead?: Effect.Effect<void>;
}

const layerSource = (
  {
    thread = () => sourceThread,
    messages = () => [],
    git = () => Effect.die("Unexpected Git command"),
    beforeProjectRead = Effect.void,
  }: SourceOptions,
  projection?: ProjectionStore.ProjectionStoreV2["Service"],
) =>
  Layer.mergeAll(
    projection
      ? Layer.succeed(ProjectionStore.ProjectionStoreV2, projection)
      : Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.sync(() =>
              threadId === claim.scope.threadId
                ? (thread() as OrchestrationV2ThreadShell | null)
                : null,
            ),
          getTimelineRevision: () => Effect.succeed(0),
          getTimelinePage: (threadId, options) =>
            Effect.sync(() => {
              if (threadId !== claim.scope.threadId || options.view !== "messages") {
                throw new Error("Unexpected timeline read");
              }
              const items = messages()
                .slice(-options.limit)
                .map((item) => ({ item }) as OrchestrationV2ProjectedTurnItem);
              return { items, totalItems: items.length, hasMore: false, hasEarlier: false };
            }),
        }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      get: (projectId) =>
        beforeProjectRead.pipe(
          Effect.as(
            projectId === claim.scope.projectId
              ? Option.some({ workspaceRoot: PROJECT_ROOT } as ProjectStore.ProjectRow)
              : Option.none(),
          ),
        ),
    }),
    Layer.succeed(VcsProcess.VcsProcess, { run: git }),
  );

const sqliteLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT)`;
    yield* migrateDispatches;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })), Layer.orDie);

export const layer = ({
  onGenerator = Effect.void,
  providerError,
  reply = () => ({ answer: "ok" }),
  source = {},
}: {
  readonly onGenerator?: Effect.Effect<void>;
  readonly providerError?: TextGenerationError;
  readonly reply?: (request: GeneratorRequest) => unknown;
  readonly source?: SourceOptions;
} = {}): Layer.Layer<GenerationPort.GenerationPort | GenerationIsolationHarness> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const generatorRuns = yield* Ref.make<ReadonlyArray<GeneratorRequest>>([]);
      const providerRuns = yield* Ref.make<ReadonlyArray<ProviderDispatch>>([]);
      const run = <S extends Schema.Top>({
        beforeDispatch = Effect.void,
        ...request
      }: TextGenerationOperations.Request<S, "generateFeature">) =>
        beforeDispatch.pipe(
          Effect.andThen(Ref.update(generatorRuns, (runs) => [...runs, request])),
          Effect.andThen(onGenerator),
          Effect.as(reply(request) as S["Type"]),
        );
      const harness = Layer.effect(
        GenerationIsolationHarness,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            generatorRuns: Ref.get(generatorRuns),
            providerRuns: Ref.get(providerRuns),
            dispatchCount: sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM t3_feature_provider_dispatches`.pipe(
              Effect.map(([row]) => row!.count),
              Effect.orDie,
            ),
          };
        }),
      );
      return Layer.merge(GenerationPort.layer, harness).pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(ENABLED).pipe(Layer.orDie),
            sqliteLayer,
            layerSource(source),
            Layer.mock(EffectOutbox.EffectOutboxV2)({ isClaimCurrent: () => Effect.succeed(true) }),
            Layer.mock(TextGenerators.TextGenerators)({
              featureRunner: (id) =>
                Effect.succeed(
                  id === GENERATOR_ID
                    ? Object.assign(run, { checkConfig: Effect.void, matchesConfig: () => true })
                    : undefined,
                ),
            }),
            Layer.mock(FeatureProviders.FeatureProviders)({
              models: () => Effect.succeed([PROVIDER_CHOICE]),
              generate: (input) =>
                input
                  .assertCurrent()
                  .pipe(
                    Effect.andThen(input.beforeDispatch ?? Effect.void),
                    Effect.andThen(Ref.update(providerRuns, (runs) => [...runs, input])),
                    Effect.andThen(
                      providerError ? Effect.fail(providerError) : Effect.succeed({ answer: "ok" }),
                    ),
                  ),
            }),
          ),
        ),
      );
    }),
  );

export const layerTransport = ({
  native = () => Effect.die("Unexpected native request"),
  http = Effect.die("Unexpected HTTP request"),
  httpClient,
  account = Effect.succeed("fixture@example.invalid"),
  replaced = () => false,
  lifecycle,
  provider,
  otherProviders = () => [],
  route,
  routes,
  kind = "openaiCompatible",
  featureInstructions,
  onHttpBody = () => {},
  projection,
  secretStore = Layer.mock(ServerSecretStore.ServerSecretStore)({
    getOrCreateRandom: (_, size) => Effect.succeed(new Uint8Array(size)),
  }),
  settings = ENABLED,
  readSecrets,
  onSettingsRead = (snapshot) => snapshot,
  source = {},
  sql,
}: {
  readonly native?: (input: FeatureGenerationInput) => Effect.Effect<unknown, TextGenerationError>;
  readonly http?: Effect.Effect<Response>;
  readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
  readonly account?: Effect.Effect<string | undefined> | (() => string | undefined);
  /** Swaps in a new live instance with the same ID, as a restart or account switch does. */
  readonly replaced?: () => boolean;
  readonly lifecycle?: Pick<ProviderInstance["orchestrationAdapter"], "retired" | "superseded">;
  readonly provider?: ProviderInstance;
  readonly otherProviders?: (instance: ProviderInstance) => ReadonlyArray<ProviderInstance>;
  readonly route?: { readonly endpoint: string; readonly credential: string };
  readonly routes?: ProviderInstance["textGeneration"]["featureGenerationRoutes"];
  readonly kind?: "openaiCompatible" | "anthropic";
  readonly featureInstructions?: string;
  readonly onHttpBody?: (body: string) => void;
  readonly projection?: ProjectionStore.ProjectionStoreV2["Service"];
  readonly secretStore?: Layer.Layer<ServerSecretStore.ServerSecretStore>;
  readonly onSettingsRead?: (
    snapshot: Effect.Success<ServerSettings.ServerSettingsService["Service"]["getSettings"]>,
  ) => Effect.Success<ServerSettings.ServerSettingsService["Service"]["getSettings"]>;
  readonly settings?: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];
  readonly readSecrets?: SecretResolver.SecretResolver["Service"]["read"];
  readonly source?: SourceOptions;
  readonly sql?: SqlClient.SqlClient;
}) => {
  const driver = provider?.driverKind ?? ProviderDriverKind.make("fixture");
  const snapshotFor = (email: string | undefined) => ({
    instanceId: PROVIDER_ID,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready" as const,
    auth: { status: "authenticated" as const, ...(email !== undefined && { email }) },
    checkedAt: "2026-06-10T00:00:00.000Z",
    models: [{ slug: PROVIDER_CHOICE.model, name: "Fixture", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });
  const snapshot = (typeof account === "function" ? Effect.sync(account) : account).pipe(
    Effect.map(snapshotFor),
  );
  const instance: ProviderInstance = provider ?? {
    instanceId: PROVIDER_ID,
    driverKind: driver,
    enabled: true,
    displayName: undefined,
    continuationIdentity: { driverKind: driver, continuationKey: "fixture" },
    snapshot: {
      getSnapshot: snapshot,
      ...(typeof account === "function" && { currentSnapshot: () => snapshotFor(account()) }),
      refresh: snapshot,
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
      resolveMaintenance: () => Effect.die("Unexpected maintenance"),
    },
    orchestrationAdapter: (lifecycle ?? {}) as ProviderInstance["orchestrationAdapter"],
    textGeneration: {
      ...TextGenerationOperations.fromRunner("fixture", () => Effect.die("Unexpected fallback")),
      generateFeature: native,
      ...(route && { featureGenerationRoute: Redacted.make(JSON.stringify(route)) }),
      ...(routes && { featureGenerationRoutes: routes }),
    },
  };
  const replacement = {
    ...instance,
    orchestrationAdapter: {
      ...instance.orchestrationAdapter,
      retired: Effect.never,
      superseded: Effect.never,
    },
  };
  const current = () => (replaced() ? replacement : instance);
  const others = otherProviders(instance);
  const roster = () => [...others, current()];
  const live = Effect.sync(current);
  return GenerationPort.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        Layer.effect(FeatureProviders.FeatureProviders, FeatureProviders.make),
        readSecrets
          ? Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
              Layer.provide(Layer.mock(SecretResolver.SecretResolver)({ read: readSecrets })),
            )
          : TextGenerators.layer,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        sql ? Layer.succeed(SqlClient.SqlClient, sql) : sqliteLayer,
        layerSource(source, projection),
        Layer.mock(EffectOutbox.EffectOutboxV2)({ isClaimCurrent: () => Effect.succeed(true) }),
        secretStore,
        ProviderInstallationGate.layer,
        Layer.mock(Registry.ProviderInstanceRegistry)({
          currentInstances: roster,
          listInstances: Effect.sync(roster),
          getInstance: (id) =>
            live.pipe(
              Effect.map((selected) =>
                selected.instanceId === id
                  ? selected
                  : others.find(({ instanceId }) => instanceId === id),
              ),
            ),
        }),
        httpClient ??
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              if (request.body._tag === "Uint8Array") {
                onHttpBody(new TextDecoder().decode(request.body.body));
              }
              return http.pipe(
                Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
              );
            }),
          ),
      ),
    ),
    Layer.updateService(ServerSettings.ServerSettingsService, (service) => ({
      ...service,
      getSettings: Effect.map(service.getSettings, onSettingsRead),
      currentSettings: () => {
        const current = service.currentSettings?.();
        return current && onSettingsRead(current);
      },
    })),
    Layer.provideMerge(
      ServerSettings.layerTest({
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [PROVIDER_ID]: { driver, enabled: true, ...settings.providerInstances?.[PROVIDER_ID] },
        },
        textGenerators: {
          [GENERATOR_ID]: {
            kind,
            baseUrl: "https://fixture.invalid/v1",
            ...settings.textGenerators?.[GENERATOR_ID],
            ...(featureInstructions === undefined ? {} : { featureInstructions }),
          },
        },
      }),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
};
