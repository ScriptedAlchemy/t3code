import * as NodeZlib from "node:zlib";

const encoder = new TextEncoder();

export interface TarEntry {
  readonly path: string;
  readonly body?: Uint8Array;
  /** The tar entry type. A regular file by default. */
  readonly type?: string;
}

function block({ path, body = new Uint8Array(), type = "0" }: TarEntry) {
  const header = new Uint8Array(512);
  const write = (value: string, offset: number) => header.set(encoder.encode(value), offset);
  write(path, 0);
  write(body.length.toString(8).padStart(11, "0"), 124);
  write(" ".repeat(8), 148);
  write(type, 156);
  write("ustar\u000000", 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
  const padding = new Uint8Array((512 - (body.length % 512)) % 512);
  return [header, body, padding];
}

function paxRecord(key: string, value: string) {
  const rest = ` ${key}=${value}\n`;
  let length = rest.length;
  while (String(length).length + rest.length !== length)
    length = String(length).length + rest.length;
  return encoder.encode(length + rest);
}

/** Packs like `npm pack`, which moves paths over 100 characters to an extended header. */
export const packTar = (entries: ReadonlyArray<TarEntry>) =>
  new Uint8Array(
    Buffer.concat([
      ...entries.flatMap((entry) =>
        entry.path.length > 100
          ? [
              ...block({ path: "PaxHeader/file", type: "x", body: paxRecord("path", entry.path) }),
              ...block({ ...entry, path: entry.path.slice(0, 99) }),
            ]
          : block(entry),
      ),
      new Uint8Array(1024),
    ]),
  );

export const gzip = (tar: Uint8Array) => new Uint8Array(NodeZlib.gzipSync(tar));
