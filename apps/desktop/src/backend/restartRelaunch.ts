// tla/plugin-restart.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** Only the Restart button ends a server with this code; a crash or a stop for repair does not. */
export const isRestartRequest = (exitCode: number | undefined, requestedCode: number) =>
  exitCode === requestedCode;

/**
 * The window and its backend share the selections read at launch, so only a relaunch may change
 * them. A backend that got none (WSL, development) reads its own when it starts.
 */
export const restartNeedsRelaunch = (bootstrap: {
  readonly featureActivation?: unknown;
  readonly providerActivation?: unknown;
}) => bootstrap.featureActivation !== undefined || bootstrap.providerActivation !== undefined;

/** The page saves last, so it also has what was typed while the backend stopped. */
export const relaunchSteps = <Stop, Save, Exit>(steps: {
  readonly stopBackend: Stop;
  readonly savePage: Save;
  readonly exit: Exit;
}): ReadonlyArray<Stop | Save | Exit> => [steps.stopBackend, steps.savePage, steps.exit];
