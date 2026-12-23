/** The text of an error from the desktop's main process: "Error invoking remote method '…': Tag: text". */
export function electronErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u, "");
}
