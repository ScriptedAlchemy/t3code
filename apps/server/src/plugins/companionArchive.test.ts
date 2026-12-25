import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";

import { unpackCompanionArchive } from "./companionArchive.ts";
import { gzip, packTar } from "./companionArchiveFixture.ts";

const body = new TextEncoder().encode("contents");
const file = { path: "package/file", body };
const long = `package/${"directory/".repeat(20)}file`;

it.effect("unpacks an npm package without its top directory", () =>
  Effect.gen(function* () {
    const tar = packTar([{ path: "package/", type: "5" }, file, { path: long, body }]);
    const files = yield* unpackCompanionArchive(gzip(tar));
    expect([...files.keys()]).toEqual(["file", long.slice("package/".length)]);
    expect([...files.values()].every((bytes) => Buffer.from(bytes).equals(body))).toBe(true);
  }),
);

const corrupt = packTar([file]);
corrupt[0]! ^= 1;

it.effect.each([
  ["a parent path", gzip(packTar([{ path: "package/../../escape", body }])), "unsafe path"],
  ["an absolute path", gzip(packTar([{ path: "/etc/passwd", body }])), "unsafe path"],
  ["a backslash path", gzip(packTar([{ path: "package/..\\escape", body }])), "unsafe path"],
  [
    "a long parent path",
    gzip(packTar([{ path: long.replace("directory", ".."), body }])),
    "unsafe path",
  ],
  ["a symbolic link", gzip(packTar([{ path: "package/link", type: "2" }])), "other than files"],
  ["a hard link", gzip(packTar([{ path: "package/link", type: "1" }])), "other than files"],
  ["a repeated file", gzip(packTar([file, file])), "repeated file"],
  ["a corrupt header", gzip(corrupt), "checksum"],
  ["a truncated tar", gzip(packTar([file]).subarray(0, 700)), "truncated"],
  ["a tar without its end", gzip(packTar([file]).subarray(0, 1024)), "truncated"],
  ["a truncated gzip", gzip(packTar([file])).subarray(0, -12), "damaged or incomplete"],
  ["a small file that expands too far", gzip(new Uint8Array(1 << 20)), "larger than allowed"],
] as const)("refuses %s", ([, archive, problem]) =>
  Effect.gen(function* () {
    const error = yield* unpackCompanionArchive(archive, 1 << 16).pipe(Effect.flip);
    expect(error.problem).toContain(problem);
  }),
);
