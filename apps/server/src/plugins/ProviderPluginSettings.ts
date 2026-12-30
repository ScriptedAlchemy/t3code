import {
  PluginSettingsError,
  type PluginSettings,
  type PluginSettingsFields,
  type PluginSettingsScalarField,
  type PluginSettingsReadInput,
  type PluginSettingsChangeInput,
  type PluginSettingsChangeResult,
  type PluginSettingsInputValue,
  type PluginSettingsValue,
} from "@t3tools/contracts/pluginCatalog";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretReference } from "@t3tools/contracts/secretReference";
import { ProviderPreparationPresets } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type {
  ProviderPreparationSettingsHooks,
  ProviderPreparationSettings,
} from "@t3tools/plugin-api/provider-preparation";
import { pluginSettingsSecret } from "@t3tools/plugin-api/provider-sources";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderDriverCatalog from "../provider/ProviderDriverCatalog.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as Settings from "../serverSettings.ts";
import { preparationMarker } from "./providerPreparationSelection.ts";

// A single atomic replacement commits the values and their secrets together. Keep
// secrets tagged even if a later release changes the field's declared type.
const Values = Schema.Record(
  Schema.String,
  Schema.Union([
    Schema.String,
    Schema.Boolean,
    Schema.Number,
    Schema.Struct({ secret: Schema.String }),
    SecretReference,
  ]),
);
type Values = typeof Values.Type;
const Document = Schema.Struct({
  values: Values,
  rows: Schema.Array(Schema.Struct({ list: Schema.String, id: Schema.String, values: Values })),
  imported: Schema.Boolean,
});
type Document = typeof Document.Type;
const encodeDocument = Schema.encodeEffect(Schema.fromJsonString(Document));
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Document));
const decodeChoices = Schema.decodeUnknownOption(ProviderPreparationPresets);

const secretStore = Effect.fn("ProviderPluginSettings.secretStore")(function* () {
  const existing = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  if (Option.isSome(existing)) return existing.value;
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(config) || Option.isNone(random))
    return yield* Effect.fail("Settings storage is unavailable.");
  return yield* ServerSecretStore.make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, config.value),
    Effect.provideService(SecureRandom.SecureRandom, random.value),
    Effect.mapError(() => "Cannot open settings storage."),
  );
});

function accountsFor(pluginId: string, settings: ServerSettings) {
  return Object.entries(settings.providerInstances).flatMap(([id, instance]) => {
    const marker = preparationMarker(instance.environment);
    return marker.kind === "selected" && marker.pluginId === pluginId
      ? [
          {
            instanceId: ProviderInstanceId.make(id),
            name: instance.displayName ?? id,
            rowId: marker.presetId,
          },
        ]
      : [];
  });
}

function sessionRoutes() {
  const sessions = new Map<ProviderInstanceId, { count: number; pending?: Effect.Effect<void> }>();
  const hold = (id: ProviderInstanceId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const active = sessions.get(id) ?? { count: 0 };
        active.count++;
        sessions.set(id, active);
        return active;
      }),
      (active) =>
        Effect.suspend(() => {
          if (--active.count > 0) return Effect.void;
          sessions.delete(id);
          return active.pending ?? Effect.void;
        }),
    );
  const refresh = Effect.fn("ProviderPluginSettings.refresh")(function* (
    ids: ProviderInstanceId[],
  ) {
    const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
    const idle = ids.filter((id) => {
      const active = sessions.get(id);
      if (!active) return true;
      active.pending = mutator.rebuild([id]);
      return false;
    });
    if (idle.length) yield* mutator.rebuild(idle);
  });
  return { hold, refresh };
}

function publicValues(fields: ReadonlyArray<PluginSettingsScalarField>, values: Values) {
  const result: Record<string, PluginSettingsValue> = {};
  for (const field of fields) {
    const value = values[field.key];
    if (field.type === "secret") {
      result[field.key] =
        typeof value === "object" && "provider" in value
          ? value
          : { saved: typeof value === "object" && "secret" in value };
    } else if (value !== undefined && typeof value !== "object") {
      result[field.key] = value;
    }
  }
  return result;
}

const editValues = Effect.fn("ProviderPluginSettings.editValues")(function* (
  fields: ReadonlyArray<PluginSettingsScalarField>,
  current: Values,
  updates: Readonly<Record<string, PluginSettingsInputValue>>,
  requireAll: boolean,
) {
  const result = { ...current };
  for (const [key, value] of Object.entries(updates)) {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field) return yield* Effect.fail("This option no longer exists.");
    if (value === null || value === "") {
      delete result[key];
    } else if (field.type === "secret" && typeof value === "string") {
      result[key] = { secret: value };
    } else if (
      (field.type === "text" && typeof value === "string") ||
      (field.type === "boolean" && typeof value === "boolean") ||
      (field.type === "secret" && typeof value === "object") ||
      (field.type === "number" &&
        typeof value === "number" &&
        value >= (field.minimum ?? -Infinity) &&
        value <= (field.maximum ?? Infinity))
    ) {
      result[key] = value;
    } else return yield* Effect.fail(`Invalid value for ${field.label}.`);
  }
  for (const field of fields) {
    if (
      field.type !== "boolean" &&
      field.required &&
      (requireAll || Object.hasOwn(updates, field.key)) &&
      !Object.hasOwn(result, field.key)
    )
      return yield* Effect.fail(`${field.label} is required.`);
  }
  return result;
});

const resolveValues = Effect.fn("ProviderPluginSettings.resolveValues")(function* (
  fields: ReadonlyArray<PluginSettingsScalarField>,
  values: Values,
) {
  const result: Record<string, string | boolean | number> = {};
  for (const field of fields) {
    const value = values[field.key];
    if (value === undefined || !Object.hasOwn(values, field.key)) continue;
    if (typeof value !== "object") {
      if (field.type !== "secret") result[field.key] = value;
    } else if (field.type === "secret") {
      if ("secret" in value) result[field.key] = value.secret;
      else {
        const resolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);
        const [secret] = Option.isSome(resolver) ? yield* resolver.value.read([value]) : [];
        if (!secret) return yield* Effect.fail("Could not read the key from the secret provider.");
        result[field.key] = secret;
      }
    }
  }
  return result;
});

export const make = Effect.fn("ProviderPluginSettings.make")(function* (
  pluginId: string,
  fields: PluginSettingsFields,
  hooks: ProviderPreparationSettingsHooks | undefined,
  stateDir: string,
) {
  const store = yield* secretStore();
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(random)) return yield* Effect.fail("Random source unavailable.");
  const name = pluginSettingsSecret(pluginId);
  const lists = fields.filter((field) => field.type === "list");
  const scalar = fields.filter((field) => field.type !== "list");
  const listFor = (key: string) => lists.find((field) => field.key === key);
  const choices: Array<{ id: string; label: string }> = [];
  const onChange = new Set<() => void>();
  const routes = sessionRoutes();
  const lock = yield* Semaphore.make(1);
  const presets = (document: Document) =>
    decodeChoices(
      document.rows.map(({ id, list, values }) => {
        const field = listFor(list);
        return { id, label: field && values[field.displayNameField] };
      }),
    );
  const save = Effect.fn("ProviderPluginSettings.save")(function* (next: Document) {
    const nextChoices = presets(next);
    if (
      Option.isNone(nextChoices) ||
      new Set(next.rows.map((row) => row.id)).size !== next.rows.length
    )
      return yield* Effect.fail(
        "Use a name of up to 128 characters on one line. A list can have up to 64 entries.",
      );
    if (new Set(nextChoices.value.map(({ label }) => label)).size !== next.rows.length)
      return yield* Effect.fail("Another entry already has this name. Choose a different one.");
    const encoded = yield* encodeDocument(next).pipe(
      Effect.mapError(() => "Invalid plugin settings."),
    );
    yield* store
      .set(name, new TextEncoder().encode(encoded))
      .pipe(Effect.mapError(() => "Could not save plugin settings."));
    document = next;
    choices.splice(0, choices.length, ...nextChoices.value);
    for (const update of onChange) update();
  }, Effect.uninterruptible);
  let document: Document = { values: {}, rows: [], imported: false };
  let importProblem: string | undefined;
  const importMessage = () => {
    if (document.imported) return hooks?.importNotice;
    return document.rows.length === 0 ? importProblem : undefined;
  };
  const read = (): PluginSettings => ({
    pluginId,
    fields: fields.map((field) =>
      field === lists[0]
        ? {
            ...field,
            description: [field.description, importMessage()]
              .filter(Boolean)
              .join(" ")
              .slice(0, 512),
          }
        : field,
    ),
    values: publicValues(scalar, document.values),
    lists: Object.fromEntries(
      lists.map((list) => [
        list.key,
        document.rows
          .filter((row) => row.list === list.key)
          .map(({ id, values }) => ({ rowId: id, values: publicValues(list.fields, values) })),
      ]),
    ),
  });
  const resolve = Effect.fn("ProviderPluginSettings.resolve")(function* (
    rowId?: string,
    source: Document = document,
  ): Effect.fn.Return<ProviderPreparationSettings, string> {
    const values = yield* resolveValues(scalar, source.values);
    if (rowId === undefined) return { values };
    const row = source.rows.find((row) => row.id === rowId);
    const list = row && listFor(row.list);
    if (!row || !list) return yield* Effect.fail("This entry no longer exists.");
    return { values, row: yield* resolveValues(list.fields, row.values) };
  });

  function safeMessage(message: string, settings: ProviderPreparationSettings) {
    const secretKeys = [...scalar, ...lists.flatMap((field) => field.fields)].filter(
      (field) => field.type === "secret",
    );
    for (const { key } of secretKeys) {
      for (const secret of [settings.values[key], settings.row?.[key]]) {
        if (typeof secret === "string" && secret && message.includes(secret))
          return "The plugin's reply is hidden because it contains a saved key.";
      }
    }
    return message.slice(0, 512);
  }

  const validate = Effect.fn("ProviderPluginSettings.validate")(function* (
    next: Document,
    rowId: string | undefined,
  ) {
    if (!hooks?.validate) return;
    const resolved = yield* resolve(rowId, next);
    const problem = hooks.validate(resolved);
    if (problem) return yield* Effect.fail(safeMessage(problem, resolved));
  });

  const saved = yield* store
    .get(name)
    .pipe(Effect.mapError(() => "Could not read plugin settings."));
  if (Option.isSome(saved)) {
    const decoded = decodeDocument(new TextDecoder().decode(saved.value));
    if (Option.isNone(decoded)) return yield* Effect.fail("Invalid saved settings.");
    document = decoded.value;
    const published = presets(document);
    if (Option.isSome(published)) choices.push(...published.value);
  } else if (hooks?.importRows && lists[0]) {
    const list = lists[0];
    // An unreadable file must not block setup here. Nothing is saved, so the next start tries again.
    yield* hooks.importRows(stateDir).pipe(
      Effect.flatMap(
        Effect.forEach(({ id, values }) =>
          editValues(list.fields, {}, values, true).pipe(
            Effect.map((values) => ({ list: list.key, id, values })),
          ),
        ),
      ),
      Effect.flatMap((rows) => {
        if (rows.length === 0) return Effect.void;
        const next = { values: {}, rows, imported: true };
        return Effect.forEach(rows, ({ id }) => validate(next, id), { discard: true }).pipe(
          Effect.andThen(save(next)),
        );
      }),
      Effect.catch((problem) =>
        Effect.sync(() => {
          importProblem = problem;
        }),
      ),
    );
  }

  function testableChoice(rowId: string) {
    const row = document.rows.find((row) => row.id === rowId);
    return row && listFor(row.list)?.testable && hooks?.test
      ? choices.find((choice) => choice.id === rowId)
      : undefined;
  }

  const change = Effect.fn("ProviderPluginSettings.change")(function* (
    input: PluginSettingsChangeInput,
  ) {
    if (input.action === "test") {
      if (!hooks?.test || !testableChoice(input.rowId))
        return yield* Effect.fail("This connection cannot be tested.");
      const settings = yield* resolve(input.rowId);
      const test = yield* hooks.test(settings).pipe(
        Effect.timeout("10 seconds"),
        Effect.mapError(() => "Could not test the connection."),
      );
      return { ...read(), test: { ok: test.ok, message: safeMessage(test.message, settings) } };
    }
    let next = document;
    let rowId: string | undefined;
    if (input.action === "set") {
      next = {
        ...document,
        values: yield* editValues(scalar, document.values, { [input.key]: input.value }, false),
      };
    } else {
      const list = listFor(input.list);
      if (!list) return yield* Effect.fail("This list no longer exists.");
      rowId =
        input.action === "addRow"
          ? yield* random.value.uuidV4().pipe(Effect.mapError(() => "Could not add this entry."))
          : input.rowId;
      const current = document.rows.find((row) => row.id === rowId && row.list === input.list);
      if (!current && input.action !== "addRow")
        return yield* Effect.fail("This entry no longer exists.");
      if (input.action === "removeRow") {
        next = { ...document, rows: document.rows.filter((row) => row !== current) };
      } else {
        const values = yield* editValues(list.fields, current?.values ?? {}, input.values, true);
        const updated = { list: input.list, id: rowId, values };
        next = {
          ...document,
          rows: current
            ? document.rows.map((row) => (row === current ? updated : row))
            : [...document.rows, updated],
        };
      }
    }
    if (input.action !== "removeRow") yield* validate(next, rowId);
    const settings = yield* (yield* Settings.ServerSettingsService).getSettings.pipe(
      Effect.mapError(() => "Could not read provider accounts."),
    );
    const ids = accountsFor(pluginId, settings)
      .filter((account) => rowId === undefined || account.rowId === rowId)
      .map(({ instanceId }) => instanceId);
    yield* save(next);
    yield* routes.refresh(ids);
    return { ...read(), ...(input.action === "addRow" && rowId ? { rowId } : {}) };
  }, lock.withPermits(1));
  return { choices, onChange, read, change, resolve, testableChoice, hold: routes.hold };
});

export type PluginSettingsRuntime = Effect.Success<ReturnType<typeof make>>;

const runtimeFor = Effect.fn("ProviderPluginSettings.runtimeFor")(function* (pluginId: string) {
  const catalog = yield* ProviderDriverCatalog.ProviderDriverCatalog;
  const settings = catalog.preparedInputs?.pluginSettings?.get(pluginId);
  if (!settings)
    return yield* new PluginSettingsError({
      message: "These options could not be loaded. Restart T3 Code to try again.",
    });
  return settings;
});

export const readPluginSettings = Effect.fn("ProviderPluginSettings.readPluginSettings")(function* (
  input: PluginSettingsReadInput,
) {
  return (yield* runtimeFor(input.pluginId)).read();
});

export const changePluginSettings = Effect.fn("ProviderPluginSettings.changePluginSettings")(
  function* (input: PluginSettingsChangeInput) {
    const runtime = yield* runtimeFor(input.pluginId);
    const result: PluginSettingsChangeResult = yield* runtime
      .change(input)
      .pipe(Effect.mapError((message) => new PluginSettingsError({ message })));
    return result;
  },
);
