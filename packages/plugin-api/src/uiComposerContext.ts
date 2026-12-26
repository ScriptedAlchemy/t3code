import type { PluginContextSource } from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import type { FeatureScope } from "./featureClient.ts";
import type { PluginSearchQuery } from "./ui.ts";

export interface ComposerContextScope {
  readonly environmentId: string;
  readonly projectId: string | null;
  readonly threadId: string | null;
}

export interface ComposerContextValue {
  readonly text: string;
  readonly sources: ReadonlyArray<PluginContextSource>;
}

interface Preparation {
  readonly scope: ComposerContextScope;
  readonly signal: AbortSignal;
  readonly invoke?: PluginSearchQuery;
}

/** Only explicit searches receive a query. A reference identifies a choice without storing its body. */
interface ComposerContextAction {
  readonly label: string;
  readonly search: (input: {
    readonly query: string;
    readonly scope: FeatureScope;
    readonly signal: AbortSignal;
    readonly invoke: PluginSearchQuery;
  }) => Promise<ReadonlyArray<{ readonly label: string; readonly reference: string }>>;
}

export interface ComposerContextCodec {
  readonly schemaVersion: number;
  /** For an action, prepare returns the visible, standalone request that the server will resolve. */
  readonly action?: ComposerContextAction;
  readonly decode: (payload: unknown) => unknown;
  readonly prepare: (
    payload: unknown,
    input: Preparation,
  ) => ComposerContextValue | Promise<ComposerContextValue>;
}

/** Binds a payload schema to its preparation, so the host never prepares an undecoded payload. */
export function defineComposerContextCodec<A>(input: {
  readonly schemaVersion: number;
  readonly action?: ComposerContextAction;
  readonly payload: Schema.Codec<A, unknown>;
  readonly prepare: (
    payload: A,
    input: Preparation,
  ) => ComposerContextValue | Promise<ComposerContextValue>;
}): ComposerContextCodec {
  const decode = Schema.decodeUnknownSync(input.payload);
  return Object.freeze({
    schemaVersion: input.schemaVersion,
    ...(input.action && { action: Object.freeze({ ...input.action }) }),
    decode,
    prepare: (payload: unknown, options: Preparation) => input.prepare(decode(payload), options),
  });
}
