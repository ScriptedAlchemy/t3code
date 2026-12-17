import {
  PluginContextPrepared,
  type ExtensionContextRecord,
  type PluginContextRecord,
  type PluginContextScope,
  type PluginContextSource,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export interface ComposerContextValue {
  readonly text: string;
  readonly sources: ReadonlyArray<PluginContextSource>;
}

export interface ComposerContextCodec {
  readonly schemaVersion: number;
  readonly decode: (payload: unknown) => unknown;
  readonly prepare: (
    payload: unknown,
    input: { readonly scope: PluginContextScope; readonly signal: AbortSignal },
  ) => ComposerContextValue | Promise<ComposerContextValue>;
}

export function defineComposerContextCodec<A>(input: {
  readonly schemaVersion: number;
  readonly payload: Schema.Codec<A, unknown>;
  readonly prepare: (
    payload: A,
    input: { readonly scope: PluginContextScope; readonly signal: AbortSignal },
  ) => ComposerContextValue | Promise<ComposerContextValue>;
}): ComposerContextCodec {
  const decode = Schema.decodeUnknownSync(input.payload);
  return Object.freeze({
    schemaVersion: input.schemaVersion,
    decode,
    prepare: (
      payload: unknown,
      scope: { readonly scope: PluginContextScope; readonly signal: AbortSignal },
    ) => input.prepare(decode(payload), scope),
  });
}

export type ComposerContextFailure = {
  readonly ok: false;
  readonly contextId: string;
  readonly reason: "unavailable" | "invalid" | "scope" | "changed";
};

export type ComposerContextPreparation =
  | ComposerContextFailure
  | { readonly ok: true; readonly records: ReadonlyArray<ExtensionContextRecord> };

export function pluginContextScopeMatches(
  record: PluginContextRecord,
  scope: PluginContextScope,
): boolean {
  return (
    record.scopePolicy === "retain" ||
    (record.scope.environmentId === scope.environmentId &&
      (record.scope.projectId === null || record.scope.projectId === scope.projectId) &&
      (record.scope.threadId === null || record.scope.threadId === scope.threadId))
  );
}

export const decodePreparedPluginContext = Schema.decodeUnknownSync(PluginContextPrepared);

export function freezeContextData<A>(value: A): A {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freezeContextData(nested);
    Object.freeze(value);
  }
  return value;
}
