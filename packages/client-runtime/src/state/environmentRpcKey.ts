// tla/plugin-screen.tla.ts model-checks this function, so this file imports nothing at runtime.

/** One key per environment and input, so an answer only ever belongs to the request that asked. */
export function environmentRpcKey<Input>(target: {
  readonly environmentId: string;
  readonly input: Input;
}): string {
  return JSON.stringify([target.environmentId, target.input]);
}
