import { PluginOperationDeclaration } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const FeatureResourceDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  kind: Schema.Literal("node-script"),
  path: Schema.String.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/),
    Schema.makeFilter((value) =>
      value
        .split("/")
        .every(
          (segment) =>
            segment !== "" &&
            segment !== "." &&
            segment !== ".." &&
            segment.length <= 255 &&
            !segment.endsWith(".") &&
            !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
        ),
    ),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["x64", "arm64"])),
  maxInputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  /** Independent stdout and stderr limits; stdout must contain one JSON value. */
  maxOutputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30_000 })),
});
type FeatureResourceDeclaration = typeof FeatureResourceDeclaration.Type;

export const assertFeatureResourcePaths = (
  resources: ReadonlyArray<FeatureResourceDeclaration>,
): void => {
  const paths: string[] = [];
  for (const resource of resources) {
    const current = resource.path.toLowerCase();
    if (
      paths.some(
        (previous) =>
          current === previous ||
          current.startsWith(`${previous}/`) ||
          previous.startsWith(`${current}/`),
      )
    ) {
      throw new Error("Feature resources must use distinct, non-overlapping portable paths.");
    }
    paths.push(current);
  }
};

const FeatureProjectEvidenceDeclaration = Schema.Struct({
  version: Schema.Literals(["1", "2"]),
});

const FeatureProjectWorkerResource = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  kind: Schema.Literals(["data", "node-worker", "native-worker"]),
  /** Keep stdin open after the launch envelope for correlated, sequential operation requests. */
  protocol: Schema.optionalKey(Schema.Literal("query-v1")),
  path: FeatureResourceDeclaration.fields.path,
  sha256: FeatureResourceDeclaration.fields.sha256,
  /** Stage verified gzip data under its path with the .gz suffix removed. */
  gzip: Schema.optionalKey(
    Schema.Struct({
      size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 201_326_592 })),
      sha256: FeatureResourceDeclaration.fields.sha256,
    }),
  ),
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 67_108_864 })),
  platforms: FeatureResourceDeclaration.fields.platforms,
  architectures: FeatureResourceDeclaration.fields.architectures,
  maxInputBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
  maxFrameBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_536 })),
});
type FeatureProjectWorkerResource = typeof FeatureProjectWorkerResource.Type;

export const FeatureProjectWorkerDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  evidence: Schema.optionalKey(FeatureProjectEvidenceDeclaration),
  restart: Schema.optionalKey(
    Schema.Struct({
      attempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
      delayMs: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30_000 })),
    }),
  ),
  resources: Schema.optionalKey(
    Schema.NonEmptyArray(FeatureProjectWorkerResource).check(Schema.isMaxLength(64)),
  ),
});
type FeatureProjectWorkerDeclaration = typeof FeatureProjectWorkerDeclaration.Type;

const decodeWorkerDeclaration = Schema.decodeUnknownSync(FeatureProjectWorkerDeclaration);
const validResourcePath = Schema.is(FeatureResourceDeclaration.fields.path);
const stagedPath = (resource: FeatureProjectWorkerResource): string =>
  resource.gzip ? resource.path.slice(0, -3) : resource.path;
const pathsOverlap = (first: string, second: string): boolean => {
  const left = first.toLowerCase();
  const right = second.toLowerCase();
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
};

export function validateFeatureProjectWorkerDeclaration(
  input: FeatureProjectWorkerDeclaration,
): void {
  const { resources = [] } = decodeWorkerDeclaration(input);
  let bytes = 0;
  let expansions = 0;
  for (const [index, resource] of resources.entries()) {
    if (resource.protocol !== undefined && resource.kind === "data")
      throw new Error("Only workers can accept queries.");
    if (resource.gzip !== undefined) {
      if (
        resource.kind !== "data" ||
        !resource.path.endsWith(".gz") ||
        !validResourcePath(stagedPath(resource))
      )
        throw new Error("Gzip expansion requires a data resource with a valid staged path.");
      if (++expansions > 1) throw new Error("Only one gzip expansion is allowed per worker.");
    }
    bytes += resource.size;
    for (const previous of resources.slice(0, index)) {
      const overlap =
        previous.platforms.some((platform) => resource.platforms.includes(platform)) &&
        previous.architectures.some((architecture) =>
          resource.architectures.includes(architecture),
        );
      if (
        overlap &&
        (resource.localId === previous.localId ||
          pathsOverlap(previous.path, resource.path) ||
          pathsOverlap(stagedPath(previous), stagedPath(resource)))
      )
        throw new Error("Project worker resources overlap on a supported target.");
    }
  }
  if (bytes > 134_217_728) throw new Error("Project worker resources exceed the bundle budget.");
}
