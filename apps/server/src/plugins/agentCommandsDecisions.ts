// tla/agent-commands.tla.ts model-checks these functions, so this file imports nothing at runtime.

/**
 * The folder an agent gets on PATH. Providers build their environment before plugins activate, so
 * the saved selection decides it, not what is running.
 */
export function agentPathFolder(selected: boolean, folder: string): string | undefined {
  return selected ? folder : undefined;
}

/**
 * What startup removes before it makes this server's folder. A server that crashed left its
 * commands behind, and agents can still have them on PATH.
 */
export function leftoverCommandTrees(root: string): ReadonlyArray<string> {
  return [root];
}

/**
 * The files to remove when an installation's scope closes. The launcher goes only while it still
 * runs this installation's script, so a replacement keeps its own.
 */
export function retiredCommandFiles(
  script: string,
  launcher: string,
  owner: string | undefined,
): ReadonlyArray<string> {
  return owner === script ? [script, launcher] : [script];
}
