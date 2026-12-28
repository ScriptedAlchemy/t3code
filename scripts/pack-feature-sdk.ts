#!/usr/bin/env node
import * as NodeBuffer from "node:buffer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash the final bytes synchronously as part of the gzip archive encoder.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { exportFeatureSdk } from "./export-feature-sdk.ts";
import { featureSdkPackageName } from "./lib/feature-sdk-target.ts";
import { inspectSdkTree } from "./lib/feature-sdk-tree.ts";

const HostManifest = Schema.fromJsonString(Schema.Struct({ engines: Schema.Unknown }));
const decodeHostManifest = Schema.decodeUnknownEffect(HostManifest);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class PackError extends Schema.TaggedError<PackError>()("PackError", {
  message: Schema.String,
}) {}

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;
const printable = (text: string) => !/[^\x20-\x7e]/.test(text);
// npm pack's fixed timestamp, so identical SDK trees produce identical archives.
const mtime = 499162500;

const header = (entry: {
  readonly name: string;
  readonly type: string;
  readonly mode: number;
  readonly size: number;
  readonly link: string;
}) => {
  const block = new Uint8Array(512);
  const text = (offset: number, value: string) => block.set(encoder.encode(value), offset);
  const octal = (offset: number, length: number, value: number) =>
    text(offset, value.toString(8).padStart(length - 1, "0"));
  text(0, entry.name);
  octal(100, 8, entry.mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, entry.size);
  octal(136, 12, mtime);
  block.fill(0x20, 148, 156);
  text(156, entry.type);
  text(157, entry.link);
  text(257, "ustar");
  text(263, "00");
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  text(148, checksum.toString(8).padStart(6, "0") + "\0");
  return block;
};

const padding = (size: number) => new Uint8Array((512 - (size % 512)) % 512);

const paxRecord = (key: string, value: string) => {
  const body = ` ${key}=${value}\n`;
  let length = byteLength(body) + 1;
  while (String(length).length + byteLength(body) !== length) length++;
  return length + body;
};

// Sorted entries with fixed owners, modes and times keep the archive reproducible.
// Relative symlinks stay links. npm installation drops links, so consumers extract with tar.
export const writeSdkArchive = Effect.fn("writeSdkArchive")(function* (
  root: string,
  archive: string,
  producer: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const chunks: Array<Uint8Array> = [];
  const entries = yield* inspectSdkTree(root);
  for (const { relative, info } of entries) {
    const file = path.join(root, relative);
    let name = "package/" + relative;
    let type = "0";
    let mode = info.mode & 0o111 ? 0o755 : 0o644;
    let link = "";
    let data: Uint8Array = new Uint8Array();
    if (info.type === "Directory") {
      [type, mode, name] = ["5", 0o755, name + "/"];
    } else if (info.type === "SymbolicLink") {
      [type, mode, link] = ["2", 0o777, yield* fs.readLink(file)];
      if (path.isAbsolute(link))
        return yield* new PackError({ message: "SDK contains an absolute link at " + relative });
    } else if (info.type === "File") {
      data = yield* fs.readFile(file);
      if (NodeBuffer.Buffer.from(data.buffer, data.byteOffset, data.length).includes(producer))
        return yield* new PackError({ message: "SDK names the producer checkout in " + relative });
    } else {
      return yield* new PackError({ message: `SDK contains a ${info.type} at ${relative}` });
    }
    // PAX paths instead of ustar prefixes: pkg.pr.new's tar reader ignores the prefix field.
    if (byteLength(name) > 100 || byteLength(link) > 100 || !printable(name + link)) {
      const records = encoder.encode(
        paxRecord("path", name) + (link ? paxRecord("linkpath", link) : ""),
      );
      chunks.push(
        header({ name: "PaxHeader", type: "x", mode: 0o644, size: records.length, link: "" }),
        records,
        padding(records.length),
      );
      [name, link] = ["PaxHeader/entry", printable(link) ? link.slice(0, 100) : ""];
    }
    chunks.push(header({ name, type, mode, size: data.length, link }), data, padding(data.length));
  }
  chunks.push(new Uint8Array(1024));
  const tar = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    tar.set(chunk, offset);
    offset += chunk.length;
  }
  const bytes = NodeZlib.gzipSync(tar, { level: 9 });
  yield* fs.writeFile(archive, bytes);
  return {
    sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    size: bytes.length,
  };
});

// Packs the exported SDK as an npm-style `package/` tarball that pkg.pr.new accepts as-is.
export const packFeatureSdk = Effect.fn("packFeatureSdk")(function* (
  output: string,
  revision: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!/^[0-9a-f]{40}$/.test(revision))
    return yield* new PackError({ message: "Pass the full 40-character host commit." });
  const root = yield* fs.realPath(yield* path.fromFileUrl(new URL("../", import.meta.url)));
  const destination = path.resolve(output);
  if (yield* fs.exists(destination))
    return yield* new PackError({ message: "Choose a new output directory." });
  const temp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const sdk = path.join(temp, "package");
  const target = yield* exportFeatureSdk(sdk);
  const host = yield* decodeHostManifest(yield* fs.readFileString(path.join(root, "package.json")));
  const name = featureSdkPackageName(target);
  const version = `0.0.0-canary.${revision}`;
  yield* fs.writeFileString(
    path.join(sdk, "package.json"),
    (yield* encodeJson({
      name,
      version,
      type: "module",
      description: "T3 feature build inputs. Extract with tar; npm install drops its links.",
      license: "MIT",
      os: [target.platform],
      cpu: [target.arch],
      ...(target.libc && { libc: [target.libc] }),
      engines: host.engines,
      gitHead: revision,
    })) + "\n",
  );
  // Run the relocated CLI so declarations describe the packaged sources, even during local edits.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  for (const target of ["web", "node"]) {
    const exit = yield* spawner.exitCode(
      ChildProcess.make(
        yield* HostProcess.ExecutablePath,
        ["scripts/feature-types/index.ts", "generate", target, `feature-types/${target}`],
        { cwd: sdk, stdout: 2, stderr: "inherit" },
      ),
    );
    if (exit !== 0)
      return yield* new PackError({ message: `Could not generate ${target} SDK declarations.` });
  }
  const staged = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(destination) });
  const distribution = path.join(staged, "distribution");
  yield* fs.makeDirectory(distribution);
  const file = `${name.slice(1).replace("/", "-")}-${version}.tgz`;
  const archive = yield* writeSdkArchive(sdk, path.join(distribution, file), root);
  yield* fs.writeFileString(path.join(distribution, "SHA256SUMS"), `${archive.sha256}  ${file}\n`);
  if (yield* fs.exists(destination))
    return yield* new PackError({ message: "Choose a new output directory." });
  yield* fs.rename(distribution, destination);
  yield* Console.log(yield* encodeJson({ name, version, file, ...archive }));
}, Effect.scoped);

const command = Command.make(
  "pack-feature-sdk",
  {
    output: Argument.String("output"),
    revision: Flag.String("revision").pipe(
      Flag.withDescription("Full host commit recorded as the canary version."),
    ),
  },
  ({ output, revision }) => packFeatureSdk(output, revision),
);
if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
