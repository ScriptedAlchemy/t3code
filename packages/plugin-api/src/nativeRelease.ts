import * as Schema from "effect/Schema";

import { ProviderPluginRelease, validateManifestUrl } from "./release.ts";
import { FeatureProvidedService, FeatureServiceDependency } from "./featureServices.ts";

export const NATIVE_PLUGIN_API_VERSION = "1";
export const NATIVE_SERVER_READ_CAPABILITY = "server.read.v1";
export const NATIVE_PLUGIN_CAPABILITIES = [
  "navigation.pages.v1",
  "navigation.sheets.v1",
  "composer.tokens.v1",
  "services.scoped.v1",
  NATIVE_SERVER_READ_CAPABILITY,
] as const;

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);
const LocalId = Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/));
export const NativePluginScope = Schema.Struct({
  environmentId: Schema.optionalKey(Identifier),
  projectId: Schema.optionalKey(Identifier),
  threadId: Schema.optionalKey(Identifier),
});
export type NativePluginScope = typeof NativePluginScope.Type;
export const NativePageParameters = Schema.Record(
  LocalId,
  Schema.String.check(Schema.isMaxLength(1024)),
);
export type NativePageParameters = typeof NativePageParameters.Type;

export const NativePluginRelease = Schema.Struct({
  format: Schema.Literals([1, 2]),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  hostApiVersion: Identifier,
  reactVersion: Identifier,
  reactNativeVersion: Identifier,
  effectVersion: Identifier,
  runtimeVersion: Identifier,
  platforms: Schema.NonEmptyArray(Schema.Literals(["ios", "android"])),
  requiredCapabilities: Schema.Array(Identifier).check(Schema.isMaxLength(32)),
  pages: Schema.Array(
    Schema.Struct({
      localId: LocalId,
      title: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(120)),
      presentation: Schema.Literals(["page", "sheet"]),
      locations: Schema.NonEmptyArray(Schema.Literals(["settings", "composer"])),
    }),
  ).check(Schema.isMaxLength(32)),
  providedServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProvidedService).check(Schema.isMaxLength(32)),
  ),
  requiredServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureServiceDependency).check(Schema.isMaxLength(32)),
  ),
  optionalServices: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureServiceDependency).check(Schema.isMaxLength(32)),
  ),
  artifact: Schema.Struct({
    ...ProviderPluginRelease.fields.artifacts.fields.web.fields,
    container: LocalId,
  }),
});
export type NativePluginRelease = typeof NativePluginRelease.Type;
export const NativePluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({ enabled: Schema.Boolean, release: NativePluginRelease }),
  ).check(Schema.isMaxLength(32)),
});
export type NativePluginSelection = typeof NativePluginSelection.Type;
const decodeSelection = Schema.decodeUnknownSync(NativePluginSelection);

export function decodeNativePluginSelection(input: unknown): NativePluginSelection {
  const selected = decodeSelection(input, { onExcessProperty: "error" });
  const plugins = new Set<string>();
  const containers = new Set<string>();
  for (const { release } of selected.plugins) {
    if (plugins.has(release.pluginId) || containers.has(release.artifact.container))
      throw new Error("Native plugin selection contains a duplicate identity.");
    plugins.add(release.pluginId);
    containers.add(release.artifact.container);
    if (new Set(release.pages.map((page) => page.localId)).size !== release.pages.length)
      throw new Error("Native plugin declares a page more than once.");
    const provided = release.providedServices ?? [];
    const dependencies = [...(release.requiredServices ?? []), ...(release.optionalServices ?? [])];
    const services = [...provided, ...dependencies];
    if (
      (release.format === 1 && services.length > 0) ||
      (release.pages.length === 0 && provided.length === 0)
    )
      throw new Error(
        "Native services require release format 2 and a plugin must contribute a page or service.",
      );
    if (services.some(({ token }) => token.target !== "native"))
      throw new Error("Native releases may declare only native-target services.");
    if (
      new Set(provided.map(({ localId }) => localId)).size !== provided.length ||
      new Set(dependencies.map(({ localId }) => localId)).size !== dependencies.length
    )
      throw new Error("Native plugin declares a service alias more than once.");
    validateManifestUrl(release.artifact.entry);
  }
  return selected;
}

export interface NativeHostCompatibility {
  readonly hostApiVersion: string;
  readonly reactVersion: string;
  readonly reactNativeVersion: string;
  readonly effectVersion: string;
  readonly runtimeVersion: string | null;
  readonly platform: string;
  readonly capabilities: readonly string[];
}

export function validateNativeCompatibility(
  release: NativePluginRelease,
  host: NativeHostCompatibility,
): void {
  for (const key of [
    "hostApiVersion",
    "reactVersion",
    "reactNativeVersion",
    "effectVersion",
    "runtimeVersion",
  ] as const)
    if (release[key] !== host[key]) throw new Error(`Native plugin requires a matching ${key}.`);
  if (!release.platforms.some((platform) => platform === host.platform))
    throw new Error("Native plugin does not support this platform.");
  const capabilities = new Set([
    ...release.requiredCapabilities,
    ...(release.providedServices?.length ||
    release.requiredServices?.length ||
    release.optionalServices?.length
      ? ["services.scoped.v1"]
      : []),
    ...release.pages.map((page) =>
      page.presentation === "sheet" ? "navigation.sheets.v1" : "navigation.pages.v1",
    ),
  ]);
  if ([...capabilities].some((capability) => !host.capabilities.includes(capability)))
    throw new Error("Native plugin requires an unavailable installed capability.");
}

export const NativePageTarget = Schema.Struct({
  pluginId: NativePluginRelease.fields.pluginId,
  pageId: LocalId,
  ...NativePluginScope.fields,
  parameters: Schema.optionalKey(NativePageParameters),
});
export type NativePageTarget = typeof NativePageTarget.Type;
export type NativePageRouteParams = Omit<NativePageTarget, "parameters"> & {
  readonly parameters?: string;
};
const decodeTarget = Schema.decodeUnknownSync(NativePageTarget);
const decodeParameters = Schema.decodeUnknownSync(Schema.fromJsonString(NativePageParameters));

export function decodeNativePageTarget(input: unknown): NativePageTarget {
  const target = decodeTarget(input, { onExcessProperty: "error" });
  if ((target.projectId || target.threadId) && !target.environmentId)
    throw new Error("A native page's project and thread require an environment.");
  if (Object.keys(target.parameters ?? {}).length > 16)
    throw new Error("Native page has too many parameters.");
  if (target.parameters && JSON.stringify(target.parameters).length > 8192)
    throw new Error("Native page parameters are too large.");
  return target;
}

export function nativePageRouteParams(input: NativePageTarget): NativePageRouteParams {
  const { parameters, ...target } = decodeNativePageTarget(input);
  return { ...target, ...(parameters ? { parameters: JSON.stringify(parameters) } : {}) };
}

export function decodeNativePageRouteParams(input: NativePageRouteParams): NativePageTarget {
  const { parameters, ...target } = input;
  if (parameters !== undefined && parameters.length > 8192)
    throw new Error("Native page parameters are too large.");
  return decodeNativePageTarget({
    ...target,
    ...(parameters === undefined ? {} : { parameters: decodeParameters(parameters) }),
  });
}

export function nativePagePath(target: NativePageTarget, presentation: "page" | "sheet"): string {
  const { pluginId, pageId, ...query } = nativePageRouteParams(target);
  const params = new URLSearchParams(query);
  return `/${presentation === "sheet" ? "extension-sheets" : "extensions"}/${encodeURIComponent(pluginId)}/${encodeURIComponent(pageId)}${params.size ? `?${params}` : ""}`;
}

export const NativeComposerToken = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(8192)),
  }),
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)),
  }),
]);
export type NativeComposerToken = typeof NativeComposerToken.Type;
export const decodeNativeComposerToken = Schema.decodeUnknownSync(NativeComposerToken);
