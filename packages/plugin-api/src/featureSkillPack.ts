// oxlint-disable-next-line effecttsgo/node-builtin-import -- The Node SDK and host must compute the same synchronous pack digest.
import * as NodeCrypto from "node:crypto";
import { fitsPluginOperation, PluginSkillPack } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { defineFeatureOperation } from "./feature.ts";
import { implementFeatureOperation } from "./featureServer.ts";

export const SKILL_PACK_LAYOUT_VERSION = 4;

const Size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const SkillPackProviderIndex = Schema.Struct({
  version: Schema.String,
  hash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  /** In pack order. Their bytes, concatenated, are what offsets address. */
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, executable: Schema.Boolean, size: Size }),
  ),
});

/** Base64 of a non-empty slice of the concatenated file bytes. */
const SkillPackProviderChunk = Schema.Struct({ data: Schema.String });

export const SkillPackProviderResponse = Schema.Union([
  SkillPackProviderIndex,
  SkillPackProviderChunk,
]);

/** The pack identity: paths, executable flags and bytes, in pack order. */
export function skillPackHash(
  entries: Iterable<{
    readonly packPath: string;
    readonly executable: boolean;
    readonly bytes: Uint8Array;
  }>,
): string {
  const hash = NodeCrypto.createHash("sha256").update(`${SKILL_PACK_LAYOUT_VERSION}:`);
  for (const entry of entries) {
    hash.update(JSON.stringify([entry.packPath, entry.executable, entry.bytes.length]));
    hash.update(entry.bytes);
  }
  return hash.digest("hex").slice(0, 16);
}

export const MAX_PROVIDER_PACK_BYTES = 64 * 1024 * 1024;
export const isProviderPackPath = (packPath: string) =>
  !packPath.toLowerCase().startsWith(".t3-") &&
  !/[\\:\0]/.test(packPath) &&
  packPath.split("/").every((part) => part !== "" && part !== "." && part !== "..");

interface FeatureSkillPackContent {
  readonly version: string;
  /** Markdown keyed by skill name, including its frontmatter. */
  readonly skills?: Readonly<Record<string, string>>;
  /** Pack-relative references, scripts, or a complete existing skills tree. */
  readonly files?: ReadonlyArray<{
    readonly path: string;
    readonly content: string | Uint8Array;
    readonly executable?: boolean;
  }>;
}

const decodeDeclaration = Schema.decodeUnknownSync(PluginSkillPack);
const skillPath = /^skills\/[a-zA-Z0-9_-]+\/SKILL\.md$/;
// Leave room for base64 expansion and the operation envelope in a 64 KiB reply.
const chunkBytes = 36 * 1024;

export function defineFeatureSkillPack(
  options: Omit<PluginSkillPack, "operationId"> & {
    readonly operationId?: string;
  },
) {
  const skillPack = decodeDeclaration({
    ...options,
    operationId: options.operationId ?? options.prefix + "-pack",
  });
  const operation = {
    localId: skillPack.operationId,
    version: "1",
    scope: "project",
    access: "read",
  } as const;
  const definition = defineFeatureOperation({
    ...operation,
    input: Schema.Struct({ offset: Schema.NullOr(Size) }),
    output: SkillPackProviderResponse,
    error: Schema.Literal("out-of-range"),
  });

  function implement({ version, skills, files = [] }: FeatureSkillPackContent) {
    const entries = [
      ...Object.entries(skills ?? {}).map(([name, markdown]) => {
        const packPath = "skills/" + name + "/SKILL.md";
        if (!skillPath.test(packPath)) throw new Error("Invalid skill name: " + name);
        return { packPath, executable: false, bytes: Buffer.from(markdown) };
      }),
      ...files.map(({ path, content, executable = false }) => ({
        packPath: path,
        executable,
        bytes: typeof content === "string" ? Buffer.from(content) : content,
      })),
    ];
    const paths = new Set<string>();
    let total = 0;
    for (const { packPath, bytes } of entries) {
      const key = packPath.normalize().toLowerCase();
      if (!isProviderPackPath(packPath) || paths.has(key))
        throw new Error("Invalid or duplicate skill pack path: " + packPath);
      paths.add(key);
      total += bytes.byteLength;
    }
    if (!entries.some(({ packPath }) => skillPath.test(packPath)))
      throw new Error("A skill pack needs at least one skills/<name>/SKILL.md file.");
    if (total > MAX_PROVIDER_PACK_BYTES) throw new Error("Skill pack exceeds the host size limit.");
    const index = {
      version,
      hash: skillPackHash(entries),
      files: entries.map(({ packPath, executable, bytes }) => ({
        path: packPath,
        executable,
        size: bytes.byteLength,
      })),
    };
    if (!fitsPluginOperation(index))
      throw new Error("Skill pack index exceeds the operation size limit.");
    const data = Buffer.concat(entries.map(({ bytes }) => bytes));
    return implementFeatureOperation(
      definition,
      Effect.fn("FeatureSkillPack.read")(function* ({ offset }) {
        if (offset === null) return index;
        if (offset >= data.length) return yield* Effect.fail("out-of-range" as const);
        return { data: data.subarray(offset, offset + chunkBytes).toString("base64") };
      }),
    );
  }
  return { skillPack, operation, implement };
}
