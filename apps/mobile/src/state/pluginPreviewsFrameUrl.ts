/** The frame URL for a session, or null while access is still being resolved. */
export function pluginPreviewFrameUrl(
  access: { readonly httpBase: string; readonly query: Readonly<Record<string, string>> } | null,
  input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly incarnation: string;
  },
): string | null {
  if (access === null) return null;
  const query = new URLSearchParams({ ...access.query, ...input }).toString();
  return `${access.httpBase}/frame?${query}`;
}
