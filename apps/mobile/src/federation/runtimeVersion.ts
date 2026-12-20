// Embedded builds with OTA disabled report no runtime version (null/empty, or the
// dev placeholder "1"): use the configured version instead. Fingerprint-policy
// versions cannot be derived in JS, so return null rather than a known mismatch.
export function resolveNativeRuntimeVersion(input: {
  readonly reported: string | null | undefined;
  readonly configured: unknown;
  readonly appVersion: string | null | undefined;
  readonly isDev: boolean;
}): string | null {
  const reported = input.reported?.trim();
  if (reported && !(input.isDev && reported === "1")) return reported;
  if (typeof input.configured === "string" && input.configured.trim())
    return input.configured.trim();
  const policy =
    typeof input.configured === "object" && input.configured !== null
      ? (input.configured as { readonly policy?: unknown }).policy
      : undefined;
  if (policy === "appVersion") return input.appVersion?.trim() || null;
  return null;
}
