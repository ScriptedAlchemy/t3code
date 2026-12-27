import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface FeatureRoute {
  readonly providerID: string;
  /** The model name on the wire, which a config entry can differ from its own ID. */
  readonly wireModel: string;
  readonly baseURL: string;
  readonly reasoningField: string | undefined;
  readonly apiKey: Redacted.Redacted<string>;
  /** Everything above; the host signs it into the user's consent. */
  readonly identity: Redacted.Redacted<string>;
}

const PACKAGE = "@opencode/ai/providers/openai-compatible";

// The pinned 2.0 client drops fields it does not know, and those can change who pays.
const Transport = Schema.Struct({
  package: Schema.Literal(PACKAGE),
  settings: Schema.Struct({ baseURL: Schema.String }),
  compatibility: Schema.optional(Schema.Struct({ reasoningField: Schema.optional(Schema.String) })),
  headers: Schema.optional(Schema.Record(Schema.String, Schema.Never)),
  body: Schema.optional(Schema.Record(Schema.String, Schema.Never)),
  /** Names a company identity whose token replaces the key. */
  experimental: Schema.optional(Schema.Never),
});
const decodeTransport = Schema.decodeUnknownOption(Transport, { onExcessProperty: "error" });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const Overlays = {
  package: Schema.optional(Schema.Unknown),
  settings: Schema.optional(Schema.Unknown),
  compatibility: Schema.optional(Schema.Unknown),
  headers: Schema.optional(Schema.Unknown),
  body: Schema.optional(Schema.Unknown),
  experimental: Schema.optional(Schema.Unknown),
};
const transportOf = (entry: Schema.Struct.Type<typeof Overlays>) =>
  Option.getOrUndefined(decodeTransport(Struct.pick(entry, Struct.keys(Overlays))));

const Models = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      modelID: Schema.String,
      providerID: Schema.String,
      enabled: Schema.Boolean,
      ...Overlays,
    }),
  ),
});
const Providers = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      integrationID: Schema.optional(Schema.String),
      ...Overlays,
    }),
  ),
});
const ActiveIntegration = Schema.Struct({
  data: Schema.Struct({
    connections: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        name: Schema.optional(Schema.String),
        status: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
});
const ConfiguredProvider = Schema.Struct({
  package: Schema.optional(Schema.Unknown),
  env: Schema.optional(Schema.Array(Schema.String)),
  settings: Schema.optional(Schema.Struct({ baseURL: Schema.optional(Schema.Unknown) })),
  models: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  identity: Schema.optional(Schema.Unknown),
});
const Configuration = Schema.Array(
  Schema.Struct({
    info: Schema.optional(
      Schema.Struct({
        providers: Schema.optional(Schema.Record(Schema.String, ConfiguredProvider)),
      }),
    ),
  }),
);

const isPlainHttpUrl = (value: string) => {
  const url = URL.parse(value);
  return (
    (url?.protocol === "http:" || url?.protocol === "https:") &&
    !url.username &&
    !url.password &&
    !/[?#]/.test(value)
  );
};

/** Models OpenCode would send with one env key to one configured endpoint. Others are left out. */
export const readFeatureRoutes = Effect.fn("OpenCode2Client.featureRoutes")(function* (
  directory: string,
  environment: NodeJS.ProcessEnv,
) {
  const read = <S extends Schema.Top>(path: string, schema: S) =>
    HttpClient.get(path, { urlParams: { "location[directory]": directory } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.retry({
        while: (error) => error.response?.status === 503,
        schedule: Schedule.spaced("250 millis"),
        times: 40,
      }),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
    );
  // A cold server reports its config at once, but lists built-in providers before configured ones.
  const { configuration, providers } = yield* Effect.all(
    {
      configuration: read("/api/config", Configuration),
      providers: read("/api/provider", Providers),
    },
    { concurrency: "unbounded" },
  ).pipe(
    Effect.repeat({
      until: ({ configuration, providers }) => {
        const listed = new Set(providers.data.map(({ id }) => id));
        return configuration.every(({ info }) =>
          Object.entries(info?.providers ?? {}).every(
            ([id, provider]) => provider.package !== PACKAGE || listed.has(id),
          ),
        );
      },
      schedule: Schedule.spaced("100 millis"),
      times: 30,
    }),
  );
  const models = yield* read("/api/model", Models);

  const routes = new Map<string, FeatureRoute>();
  for (const provider of providers.data) {
    const declared = configuration.flatMap(({ info }) => info?.providers?.[provider.id] ?? []);
    const baseURL = transportOf(provider)?.settings.baseURL;
    if (
      baseURL === undefined ||
      !isPlainHttpUrl(baseURL) ||
      !declared.some(({ settings }) => settings?.baseURL === baseURL) ||
      declared.some(({ identity }) => identity !== undefined)
    )
      continue;
    const integrationID = encodeURIComponent(provider.integrationID ?? provider.id);
    const integration = yield* read(`/api/integration/${integrationID}`, ActiveIntegration);
    // OpenCode signs in with the first connection, and lists saved credentials before env keys.
    const active = integration.data.connections[0];
    if (active?.type !== "env" || active.name === undefined || active.status !== undefined)
      continue;
    const envName = active.name;
    const apiKey = environment[envName];
    if (!apiKey || !declared.some(({ env }) => env?.includes(envName))) continue;

    for (const model of models.data) {
      const transport = transportOf(model);
      if (
        model.providerID !== provider.id ||
        !model.enabled ||
        transport?.settings.baseURL !== baseURL ||
        !declared.some(({ models }) => models !== undefined && Object.hasOwn(models, model.id))
      )
        continue;
      const slug = `${provider.id}/${model.id}`;
      const reasoningField = transport.compatibility?.reasoningField;
      routes.set(slug, {
        providerID: provider.id,
        wireModel: model.modelID,
        baseURL,
        reasoningField,
        apiKey: Redacted.make(apiKey, { label: "OpenCode provider key" }),
        identity: Redacted.make(
          encodeJson([slug, model.modelID, baseURL, reasoningField ?? null, envName, apiKey]),
          { label: "OpenCode feature route" },
        ),
      });
    }
  }
  return routes as ReadonlyMap<string, FeatureRoute>;
});
