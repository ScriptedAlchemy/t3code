import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, concatBytes } from "@noble/hashes/utils";
import type { PluginScreenView } from "@t3tools/contracts/pluginScreens";

import type { PluginScreen } from "./screens.ts";

const MAX_BYTES = 12 * 1024 * 1024;
/** Download and first paint get separate budgets on a cold phone. */
export const visualTimeoutMs = (loaded: boolean) => (loaded ? 30_000 : 15_000);
const policy = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "connect-src data: blob:",
  "img-src data: blob:",
  "font-src data:",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
].join("; ");

function dataExpression(data: string) {
  if (data.length > 32_768) throw new Error("Plugin visual data exceeds the limit.");
  JSON.parse(data);
  // Parse as JSON even for keys such as __proto__. No data can end the surrounding script tag.
  return `JSON.parse(${JSON.stringify(data).replaceAll("<", "\\u003c")})`;
}

export function pluginVisualUpdate(data: string): string {
  try {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- JavaScript executed by the isolated page.
    return `window.dispatchEvent(new CustomEvent("t3-plugin-view",{detail:${dataExpression(data)}}));true;`;
  } catch {
    return 'window.ReactNativeWebView.postMessage("t3-visual-error");true;';
  }
}

/** Schedule from a settled answer, so slow reads never overlap or restart one another. */
export function scheduleVisualRefresh(refresh: () => void) {
  // oxlint-disable-next-line effecttsgo/global-timers -- Mounted by the foreground native view, outside Effect.
  const timer = setTimeout(refresh, 5_000);
  return () => clearTimeout(timer);
}

async function readScript(response: Response) {
  if (
    !response.ok ||
    response.redirected ||
    Number(response.headers.get("content-length")) > MAX_BYTES
  ) {
    await response.body?.cancel();
    throw new Error("Invalid plugin visual response.");
  }
  // React Native's fetch can deliver only a buffered response.
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return concatBytes(...chunks);
      size += chunk.value.byteLength;
      if (size > MAX_BYTES) throw new Error("Plugin visual exceeds the limit.");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/** Only the installed release can provide code. The WebView never receives the server address. */
export async function loadPluginVisual(
  httpBaseUrl: string,
  screen: PluginScreen,
  visual: NonNullable<PluginScreenView["visual"]>,
  signal: AbortSignal,
): Promise<string> {
  const inventory = screen.source.webInventory;
  if (
    !inventory ||
    !/^[a-f0-9]{64}$/.test(inventory) ||
    !/^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/.test(screen.localId)
  )
    throw new Error("No installed visual for this screen.");
  const url = new URL(
    `/federation/installed/${inventory}/web/${screen.localId}.visual.js`,
    httpBaseUrl,
  );
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password)
    throw new Error("Invalid plugin host.");
  const initial = dataExpression(visual.data);
  const bytes = await readScript(
    // oxlint-disable-next-line effecttsgo/global-fetch -- The native WebView owns this abortable request outside Effect.
    await fetch(url.href, { signal, credentials: "omit", redirect: "error" }),
  );
  if (
    signal.aborted ||
    !bytes.length ||
    bytes.length > MAX_BYTES ||
    bytesToHex(sha256(bytes)) !== visual.sha256
  )
    throw new Error("Plugin visual failed verification.");
  const script = new TextDecoder().decode(bytes);
  if (/<\/script|<!--/i.test(script)) throw new Error("Plugin visual must be inline-safe.");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"></head><body><div id="root"></div><script>window.__T3_PLUGIN_DATA__=${initial};</script><script>${script}</script></body></html>`;
}
