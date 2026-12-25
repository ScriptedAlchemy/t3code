import * as NodeZlib from "node:zlib";

import { ProviderInstallationError } from "@t3tools/plugin-api/installation";
import * as Effect from "effect/Effect";

const BLOCK = 512;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

const text = new TextDecoder("utf-8", { fatal: true });
const isZero = (byte: number) => byte === 0;

/** A text header field ends at its first NUL. */
function field(header: Uint8Array, start: number, length: number) {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return text.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function octal(header: Uint8Array, start: number, length: number) {
  const digits = field(header, start, length).trim();
  if (!/^[0-7]+$/.test(digits)) throw new Error("Invalid number in an archive header.");
  return Number.parseInt(digits, 8);
}

/** Pax records are `<length> <key>=<value>\n`, where the length counts the whole record. */
function readPax(body: Uint8Array) {
  const records = new Map<string, string>();
  for (let offset = 0; offset < body.length;) {
    const space = body.indexOf(0x20, offset);
    const digits = space === -1 ? "" : text.decode(body.subarray(offset, space));
    const end = offset + Number(digits);
    if (!/^[1-9]\d*$/.test(digits) || end <= space || end > body.length || body[end - 1] !== 0x0a) {
      throw new Error("Invalid extended archive header.");
    }
    const record = text.decode(body.subarray(space + 1, end - 1));
    const separator = record.indexOf("=");
    const key = record.slice(0, separator);
    if (separator < 1 || records.has(key)) throw new Error("Invalid extended archive header.");
    records.set(key, record.slice(separator + 1));
    offset = end;
  }
  return records;
}

function readTar(tar: Uint8Array) {
  const files = new Map<string, Uint8Array>();
  let pax: Map<string, string> | undefined;
  for (let offset = 0; ;) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.length < BLOCK) throw new Error("The archive is truncated.");
    if (header.every(isZero)) {
      const end = tar.subarray(offset);
      if (pax || end.length < 2 * BLOCK || !end.every(isZero)) {
        throw new Error("The archive does not end correctly.");
      }
      return files;
    }
    const checksum = header.reduce(
      (sum, byte, index) => sum + (index >= 148 && index < 156 ? 0x20 : byte),
      0,
    );
    if (checksum !== octal(header, 148, 8)) throw new Error("Invalid archive header checksum.");
    const size = octal(header, 124, 12);
    const start = offset + BLOCK;
    if (start + size > tar.length) throw new Error("The archive is truncated.");
    const body = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / BLOCK) * BLOCK;

    const type = field(header, 156, 1);
    if (type === "x" && !pax) {
      pax = readPax(body);
      continue;
    }
    if (type !== "" && type !== "0" && type !== "5") {
      throw new Error("The archive holds something other than files and directories.");
    }
    if (Number(pax?.get("size") ?? size) !== size) throw new Error("Conflicting file sizes.");
    const prefix = field(header, 257, 6) === "ustar" ? field(header, 345, 155) : "";
    const name = field(header, 0, 100);
    const path = pax?.get("path") ?? (prefix ? `${prefix}/${name}` : name);
    pax = undefined;
    const parts = (type === "5" ? path.replace(/\/$/, "") : path).split("/");
    if (
      /[\\\p{Cc}]/u.test(path) ||
      parts.some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error("The archive holds an unsafe path.");
    }
    if (type === "5") continue;
    // npm puts everything in one directory, usually `package`, and ignores its name.
    const file = parts.slice(1).join("/");
    if (!file || files.has(file)) throw new Error("The archive holds a stray or repeated file.");
    files.set(file, body);
  }
}

/**
 * Unpacks an npm package in memory. Nothing here is trusted: the caller checks every file it uses
 * against its pin and never uses an archive path as a file name.
 */
export const unpackCompanionArchive = Effect.fn("PluginInstaller.unpackCompanionArchive")(
  function* (bytes: Uint8Array, maxBytes = MAX_UNPACKED_BYTES) {
    const tar = yield* Effect.callback<Uint8Array, ProviderInstallationError>((resume) => {
      NodeZlib.gunzip(bytes, { maxOutputLength: maxBytes }, (cause, result) => {
        if (!cause) return resume(Effect.succeed(result));
        const problem =
          "code" in cause && cause.code === "ERR_BUFFER_TOO_LARGE"
            ? "The plugin archive is larger than allowed."
            : "The plugin archive is damaged or incomplete.";
        resume(Effect.fail(new ProviderInstallationError({ problem, cause })));
      });
    });
    return yield* Effect.try({
      try: () => readTar(tar),
      catch: (cause) =>
        new ProviderInstallationError({
          problem:
            `The plugin archive cannot be used. ${cause instanceof Error ? cause.message : ""}`.trim(),
          cause,
        }),
    });
  },
);
