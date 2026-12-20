// Embedded builds with OTA disabled report no runtime version (null/empty, or the
// dev placeholder "1"): use the configured version instead. Fingerprint-policy
// versions cannot be derived in JS, so return null rather than a known mismatch.
export function resolveNativeRuntimeVersion(input: {
  readonly reported: string | null | undefined;
  readonly configured: unknown;
  readonly appVersion: string | null | undefined;
  readonly isDev: boolean;
  readonly embedded?: string | null | undefined;
}): string | null {
  const reported = input.reported?.trim();
  if (reported && !(input.isDev && reported === "1")) return reported;
  // The bundle command stamps the host's resolved runtime version into the JS
  // (fingerprint-policy builds included); it is this bundle's embedded identity.
  const embedded = input.embedded?.trim();
  if (embedded) return embedded;
  if (typeof input.configured === "string" && input.configured.trim())
    return input.configured.trim();
  const policy =
    typeof input.configured === "object" && input.configured !== null
      ? (input.configured as { readonly policy?: unknown }).policy
      : undefined;
  if (policy === "appVersion") return input.appVersion?.trim() || null;
  return null;
}
