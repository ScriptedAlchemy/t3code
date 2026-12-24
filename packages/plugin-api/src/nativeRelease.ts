import * as Schema from "effect/Schema";

import {
  FeatureProvidedService,
  FeatureServiceDependency,
  featureServiceKey,
} from "./featureServices.ts";
import { Identifier, LocalId, PluginId } from "./identifier.ts";
import { validateManifestUrl } from "./release.ts";

export const NATIVE_PLUGIN_API_VERSION = "1";
export const NATIVE_SERVER_READ_CAPABILITY = "server.read.v1";
export const NATIVE_SCOPED_SERVICES_CAPABILITY = "services.scoped.v1";
export const NATIVE_PLUGIN_CAPABILITIES = [
  "navigation.pages.v1",
  "navigation.sheets.v1",
  "composer.tokens.v1",
  NATIVE_SERVER_READ_CAPABILITY,
  NATIVE_SCOPED_SERVICES_CAPABILITY,
] as const;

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

const services = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(Schema.NonEmptyArray(schema).check(Schema.isMaxLength(32)));

export const NativePluginRelease = Schema.Struct({
  /** Format 2 adds service declarations and releases that only provide services. */
  format: Schema.Literals([1, 2]),
  pluginId: PluginId,
  releaseId: Identifier,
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
  providedServices: services(FeatureProvidedService),
  requiredServices: services(FeatureServiceDependency),
  optionalServices: services(FeatureServiceDependency),
  artifact: Schema.Struct({
    entry: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed()),
    expose: Schema.String.check(Schema.isPattern(/^\.\/[a-zA-Z0-9][a-zA-Z0-9_./-]*$/)),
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

export function declaresNativeServices(release: NativePluginRelease): boolean {
  return [release.providedServices, release.requiredServices, release.optionalServices].some(
    (declared) => declared !== undefined,
  );
}

function validateServiceDeclarations(release: NativePluginRelease): void {
  const provided = release.providedServices ?? [];
  const dependencies = [...(release.requiredServices ?? []), ...(release.optionalServices ?? [])];
  if (release.format === 1 && declaresNativeServices(release))
    throw new Error("Native plugin services require release format 2.");
  if (release.pages.length === 0 && (release.format === 1 || provided.length === 0))
    throw new Error("Native plugin must declare a page or, at format 2, a provided service.");
  if ([...provided, ...dependencies].some(({ token }) => token.target !== "native"))
    throw new Error("Native plugin can only declare native-target services.");
  if (
    [provided, dependencies].some(
      (declared) => new Set(declared.map(({ localId }) => localId)).size !== declared.length,
    ) ||
    new Set(provided.map(({ token }) => featureServiceKey(token))).size !== provided.length ||
    dependencies.some(({ providers }) => new Set(providers).size !== providers.length)
  )
    throw new Error("Native plugin declares a service more than once.");
}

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
    validateServiceDeclarations(release);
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
    ...release.pages.map((page) =>
      page.presentation === "sheet" ? "navigation.sheets.v1" : "navigation.pages.v1",
    ),
    ...(declaresNativeServices(release) ? [NATIVE_SCOPED_SERVICES_CAPABILITY] : []),
  ]);
  const missing = [...capabilities].filter((capability) => !host.capabilities.includes(capability));
  if (missing.length > 0)
    throw new Error(
      `Native plugin requires an unavailable installed capability: ${missing.join(", ")}.`,
    );
}

export const NativePageTarget = Schema.Struct({
  pluginId: PluginId,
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
