import {
  ComposerContextId,
  ComposerContextRecord,
  PluginContextPrepared,
  PluginContextRecord,
  type PluginContextSource,
} from "@t3tools/contracts/composerContext";
import type { PluginSearchQuery } from "@t3tools/plugin-api/ui";
import type { RegisteredContextCodec } from "@t3tools/plugin-api/ui-registry";
import {
  collectComposerContextReferences,
  hasUnavailablePluginContext,
  pluginContextMatchesScope,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";

import { featureContributionGeneration } from "./admission.ts";
import type { ContextCodecPin } from "./contextRules.ts";
import type { PluginRuntimeContribution } from "./contributions.ts";
import type {
  ComposerContextAnswer,
  ComposerContextMount,
  PluginContextChoice,
} from "./protocol.ts";

export type { ContextCodecPin } from "./contextRules.ts";

type Config = Parameters<typeof featureContributionGeneration>[0];
type Scope = ComposerContextMount["scope"];

const decodePrepared = Schema.decodeUnknownSync(PluginContextPrepared, {
  onExcessProperty: "error",
});
const isContextRecord = Schema.is(ComposerContextRecord);
const isPluginContextRecord = Schema.is(PluginContextRecord);
const unavailable: ComposerContextAnswer = { kind: "unavailable" };

/** How long a codec may read before web gives up on it; the host waits a little longer. */
const CODEC_DEADLINE_MS = 20_000;
export const COMPOSER_CONTEXT_TIMEOUT_MS = 25_000;

/**
 * Answers one composer context mount with the admitted releases' live codecs, as web's composer
 * runs them: decode first, then prepare, then the prepared value's own schema with the codec's
 * release. Every read goes through `invoke`, and only a thread read of the codec's own release is
 * attempted. Any failure answers `unavailable`, which the host treats as a refusal.
 */
export async function answerComposerContext(
  codecs: ReadonlyArray<RegisteredContextCodec>,
  mount: ComposerContextMount,
  invokeFor: (codec: RegisteredContextCodec, signal: AbortSignal) => PluginSearchQuery,
): Promise<ComposerContextAnswer> {
  const admitted = (entry: RegisteredContextCodec) =>
    mount.admitted.some(
      (release) => release.pluginId === entry.pluginId && release.releaseId === entry.releaseId,
    );
  const find = (id: string, schemaVersion?: number) =>
    codecs.find(
      (entry) =>
        entry.id === id &&
        admitted(entry) &&
        (schemaVersion === undefined || entry.schemaVersion === schemaVersion),
    );
  const deadline = AbortSignal.timeout(CODEC_DEADLINE_MS);
  const prepare = async (entry: RegisteredContextCodec, reference: unknown) => {
    const payload = structuredClone(reference);
    entry.codec.decode(payload);
    const value = await entry.codec.prepare(payload, {
      scope: mount.scope,
      invoke: invokeFor(entry, deadline),
      signal: deadline,
    });
    return decodePrepared({ text: value.text, sources: value.sources, releaseId: entry.releaseId });
  };
  try {
    const { request } = mount;
    switch (request.kind) {
      case "actions":
        return {
          kind: "actions",
          actions: codecs.flatMap((entry) => {
            const label = entry.codec.action?.label;
            // Web shows an action whose untrimmed label has text and fits.
            return admitted(entry) &&
              typeof entry.codec.action?.search === "function" &&
              typeof label === "string" &&
              label.trim().length > 0 &&
              label.length <= 200
              ? [{ codecId: entry.id, label: label.trim() }]
              : [];
          }),
        };
      case "prepare": {
        const entries = request.records.map((record) =>
          find(`${record.pluginId}/${record.codecId}`, record.schemaVersion),
        );
        if (entries.some((entry) => entry === undefined)) return unavailable;
        const prepared = await Promise.all(
          request.records.map((record, index) => prepare(entries[index]!, record.payload)),
        );
        return deadline.aborted ? unavailable : { kind: "prepared", prepared };
      }
      case "select": {
        const entry = find(request.codecId);
        if (!entry) return unavailable;
        const prepared = await prepare(entry, request.choice.reference);
        return deadline.aborted ? unavailable : { kind: "prepared", prepared: [prepared] };
      }
      case "search": {
        const entry = find(request.codecId);
        const action = entry?.codec.action;
        if (!entry || !action || typeof action.search !== "function") return unavailable;
        const query = request.query.trim();
        if (!query) return { kind: "choices", choices: [] };
        const choices = await action.search({
          scope: mount.scope,
          query,
          invoke: invokeFor(entry, deadline),
          signal: deadline,
        });
        if (deadline.aborted || !Array.isArray(choices) || choices.length > 10) return unavailable;
        if (choices.some((choice) => !isChoice(choice))) return unavailable;
        return {
          kind: "choices",
          choices: choices.map(({ label, reference }) => ({ label, reference })),
        };
      }
    }
  } catch {
    return unavailable;
  }
}

const isChoice = (choice: unknown): choice is PluginContextChoice => {
  if (typeof choice !== "object" || choice === null) return false;
  const { label, reference } = choice as Record<string, unknown>;
  return (
    typeof label === "string" &&
    label.trim() === label &&
    label.length > 0 &&
    label.length <= 200 &&
    typeof reference === "string" &&
    reference.length > 0 &&
    reference.length <= 2048
  );
};

/** The codecs of the releases this environment runs exactly as served. */
export function contextCodecPins(
  config: Config,
  environmentId: string,
  contributions: ReadonlyArray<PluginRuntimeContribution>,
): ReadonlyArray<ContextCodecPin> {
  return contributions.flatMap((entry) => {
    if (entry.surface !== "composer.context" || entry.codecSchemaVersion === undefined) return [];
    const generation = featureContributionGeneration(config, environmentId, entry);
    return generation === null
      ? []
      : [
          {
            codecId: entry.id,
            pluginId: entry.pluginId,
            releaseId: entry.releaseId,
            schemaVersion: entry.codecSchemaVersion,
            generation,
          },
        ];
  });
}

const pinFor = (pins: ReadonlyArray<ContextCodecPin>, record: PluginContextRecord) =>
  pins.find(
    (pin) =>
      pin.pluginId === record.pluginId &&
      pin.codecId === `${record.pluginId}/${record.codecId}` &&
      pin.schemaVersion === record.schemaVersion,
  );

export type PluginContextSendPlan = ReadonlyArray<{
  readonly record: PluginContextRecord;
  /** Null for an optional record whose codec is gone; it is sent as an empty receipt. */
  readonly pin: ContextCodecPin | null;
}>;

/**
 * Whether a draft's plugin records may be sent in this thread, and through which codec each is
 * read again. Null when any record or reference lacks what this thread needs, as on web: a record
 * the prompt does not reference, a reference without its record, a record from another scope, or a
 * required record whose codec is missing. A codec that is present but refused still blocks.
 */
export function planPluginContextSend(
  scope: Scope,
  prompt: string,
  records: ReadonlyArray<PluginContextRecord>,
  pins: ReadonlyArray<ContextCodecPin>,
): PluginContextSendPlan | null {
  const referenced = new Set(
    collectComposerContextReferences(prompt).flatMap((ref) =>
      ref.kind === "plugin" ? [ref.contextId] : [],
    ),
  );
  if (
    new Set(records.map((record) => record.contextId)).size !== records.length ||
    records.some((record) => !referenced.has(record.contextId)) ||
    hasUnavailablePluginContext(
      prompt,
      records.map((record) => ({ ...record, required: false })),
    )
  )
    return null;
  const plan = [];
  for (const record of records) {
    if (
      record.scopePolicy !== "retain" &&
      !pluginContextMatchesScope(record.scope, scope as PluginContextRecord["scope"])
    )
      return null;
    const pin = pinFor(pins, record) ?? null;
    if (!pin && record.required) return null;
    plan.push({ record, pin });
  }
  return plan;
}

const sameSources = (
  before: ReadonlyArray<PluginContextSource>,
  after: ReadonlyArray<PluginContextSource>,
) =>
  before.length === after.length &&
  before.every(
    (source, index) =>
      source.sourceId === after[index]?.sourceId &&
      source.sourceRevision === after[index]?.sourceRevision,
  );

/**
 * One send's receipt for a plugin record, as web sends it. The draft's payload never enters it:
 * only what the live codec prepared for this send, with the release and generation that prepared
 * it. Null when the codec read other sources than the record names, or the receipt would not
 * decode; either must stop the send, since the server drops records it cannot decode.
 */
export function pluginContextReceipt(
  record: PluginContextRecord,
  fresh: {
    readonly scope: Scope | PluginContextRecord["scope"];
    readonly generation: string;
    readonly prepared: PluginContextPrepared;
  } | null,
): ComposerContextRecord | null {
  const { pluginId, codecId, schemaVersion, contextId, label } = record;
  const base = { kind: "plugin" as const, version: 1 as const, contextId, label };
  if (!fresh) return { ...base, payload: { pluginId, codecId, schemaVersion } };
  if (!sameSources(record.sources, fresh.prepared.sources)) return null;
  const receipt = {
    ...base,
    payload: {
      pluginId,
      codecId,
      schemaVersion,
      generation: fresh.generation,
      scope: fresh.scope,
      prepared: fresh.prepared,
    },
  };
  return isContextRecord(receipt) ? receipt : null;
}

/** Receipts for a whole send plan, or null when any one cannot be sent. */
export function pluginContextReceipts(
  scope: Scope,
  plan: PluginContextSendPlan,
  prepared: ReadonlyArray<PluginContextPrepared>,
): ReadonlyArray<ComposerContextRecord> | null {
  const live = plan.filter(({ pin }) => pin !== null);
  if (prepared.length !== live.length) return null;
  const receipts: ComposerContextRecord[] = [];
  let next = 0;
  for (const { record, pin } of plan) {
    const fresh = pin === null ? null : prepared[next++]!;
    if (fresh !== null && fresh.releaseId !== pin!.releaseId) return null;
    const receipt = pluginContextReceipt(
      record,
      pin === null || fresh === null
        ? null
        : { scope, generation: pin.generation, prepared: fresh },
    );
    if (!receipt) return null;
    receipts.push(receipt);
  }
  return receipts;
}

/**
 * The inline record a picked choice adds to a draft, as web adds it. Its preview only shows: a
 * send reads it again. Null when the codec's answer does not make a record this send may carry.
 */
export function pluginContextRecordFromChoice(input: {
  readonly scope: Scope;
  readonly pin: Pick<ContextCodecPin, "codecId" | "pluginId" | "releaseId" | "schemaVersion">;
  readonly choice: PluginContextChoice;
  readonly prepared: PluginContextPrepared;
  readonly contextId: string;
}): PluginContextRecord | null {
  const { scope, pin, choice, prepared } = input;
  if (prepared.releaseId !== pin.releaseId) return null;
  const record = {
    version: 1,
    kind: "plugin",
    contextId: ComposerContextId.make(input.contextId),
    label: choice.label.trim(),
    pluginId: pin.pluginId,
    codecId: pin.codecId.slice(pin.pluginId.length + 1),
    schemaVersion: pin.schemaVersion,
    required: true,
    scope,
    scopePolicy: "block",
    sources: prepared.sources,
    payload: choice.reference,
    prepared,
  };
  return isPluginContextRecord(record) ? record : null;
}

/** The plugin records a draft holds, as drafts keep them: never a sent receipt. */
export function draftPluginRecords(
  context: { readonly records: ReadonlyArray<ComposerContextRecord> } | undefined,
): ReadonlyArray<PluginContextRecord> {
  return (context?.records ?? []).filter(
    (record): record is PluginContextRecord =>
      record.kind === "plugin" && isPluginContextRecord(record),
  );
}

/** What a send carries instead of its draft's context, and the context it was prepared from. */
export interface PreparedSendContext<Context> {
  readonly forContext: Context;
  readonly context: Context;
}

/** The draft's context with each planned plugin record replaced by its receipt. */
export function contextWithReceipts<
  Context extends { readonly records: ReadonlyArray<ComposerContextRecord> },
>(
  context: Context,
  plan: PluginContextSendPlan,
  receipts: ReadonlyArray<ComposerContextRecord>,
): Context {
  const byId = new Map(plan.map(({ record }, index) => [record.contextId, receipts[index]!]));
  return {
    ...context,
    records: context.records.map((record) => byId.get(record.contextId) ?? record),
  };
}

/**
 * One codec request's wait for its page. Settles once, with the page's answer, or `unavailable`
 * when the page failed or the host's timeout ran out first.
 */
export function startContextWait(settle: (answer: ComposerContextAnswer) => void) {
  let done = false;
  const finish = (answer: ComposerContextAnswer) => {
    if (done) return;
    done = true;
    settle(answer);
  };
  return {
    answer: finish,
    fail: () => finish(unavailable),
    timeOut: () => finish(unavailable),
  };
}

/** How one pick of a codec action ended, for the client to tell the user. */
export type ContextPickOutcome =
  | "cancelled"
  | "unavailable"
  | "empty"
  | "full"
  | "inserted"
  | "stale";

/**
 * One pick of a codec action, as web's context menu runs it: ask for a query, search the codec,
 * let the user choose, prepare the choice and put it in the draft. The client brings its own
 * dialogs and draft; a codec that fails at any step ends the pick as `unavailable`.
 */
export async function pickPluginContext(
  action: { readonly codecId: string; readonly label: string },
  ports: {
    readonly ask: (title: string) => Promise<string | null>;
    readonly search: (
      codecId: string,
      query: string,
    ) => Promise<ReadonlyArray<PluginContextChoice> | null>;
    readonly choose: (
      title: string,
      choices: ReadonlyArray<PluginContextChoice>,
    ) => Promise<PluginContextChoice | null>;
    readonly select: (
      codecId: string,
      choice: PluginContextChoice,
    ) => Promise<PluginContextRecord | null>;
    /** False when the draft already holds as many records as a message can carry. */
    readonly insert: (record: PluginContextRecord) => boolean;
    /** Whether the draft the pick started in may still take the record; checked just before. */
    readonly stillCurrent?: () => boolean;
  },
): Promise<ContextPickOutcome> {
  const query = (await ports.ask(action.label))?.trim();
  if (!query) return "cancelled";
  const choices = await ports.search(action.codecId, query);
  if (choices === null) return "unavailable";
  if (choices.length === 0) return "empty";
  const choice = await ports.choose(action.label, choices);
  if (choice === null) return "cancelled";
  const record = await ports.select(action.codecId, choice);
  if (record === null) return "unavailable";
  if (ports.stillCurrent?.() === false) return "stale";
  return ports.insert(record) ? "inserted" : "full";
}
