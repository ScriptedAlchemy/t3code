import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";

import { writeFileAtomically } from "../lib/atomic-file";
import {
  attachRemoteBundleStore,
  createRemoteBundleStore,
  type BundleFiles,
  type RemoteBundleOutcome,
} from "./remoteBundleStore";

// Documents, not the cache folder: the system empties that one when the device runs short of
// space, and a plugin that opened once has to open again without a network.
const folder = () => new Directory(Paths.document, "native-plugin-code");

const deviceFiles: BundleFiles = {
  read: async (name) => {
    const file = new File(folder(), name);
    return file.exists ? file.text() : null;
  },
  write: (name, text) => writeFileAtomically(new File(folder(), name), text),
  remove: async (name) => {
    const file = new File(folder(), name);
    if (file.exists) file.delete();
  },
  list: async () => (folder().exists ? folder().list() : []).map((item) => item.name),
};

async function download(url: string, waitMs: number) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), waitMs);
  try {
    // The digest decides what is current, so an HTTP cache must not answer with an older file.
    const response = await fetch(url, {
      signal: abort.signal,
      headers: { "Cache-Control": "no-cache" },
    });
    return { status: response.status, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

function evaluate(source: string) {
  // Hermes eval runs globally, and a production bundle's first line sets `__DEV__` to false: the
  // host's development mode must survive it, as it does on the package's own download path.
  const scope = globalThis as { __DEV__?: boolean };
  const development = scope.__DEV__;
  try {
    // oxlint-disable-next-line no-eval -- Running a downloaded bundle is this function's purpose; its digest was checked first.
    (0, eval)(source);
  } finally {
    scope.__DEV__ = development;
  }
}

// One line per plugin and launch, so a device log shows whether any code was downloaded.
function report({ entry, from, downloaded, kept, reason }: RemoteBundleOutcome) {
  const line = `[native-plugin-code] ${entry} from=${from} downloaded=${downloaded} kept=${kept}`;
  if (from === "unavailable") console.warn(`${line} reason=${reason}`);
  else console.info(reason ? `${line} reason=${reason}` : line);
}

/** Keeps native plugin code on this device and runs it from there. */
export function keepRemoteBundlesOnDevice(
  runtime: Parameters<typeof attachRemoteBundleStore>[1],
): ReturnType<typeof attachRemoteBundleStore> {
  return attachRemoteBundleStore(
    createRemoteBundleStore({
      files: deviceFiles,
      sha256: (text) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text),
      download,
      evaluate,
      report,
    }),
    runtime,
  );
}
